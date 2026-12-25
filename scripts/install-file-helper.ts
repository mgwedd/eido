// Builds the gate's confined file helper, installs it into a directory only the gate's user can
// write, and pins it in the stack's settings (ADR 0006, "Provenance"; #463). Where no stack is set up,
// or the plane split runs the gate, it prints the pin for the gate's configuration instead.
// Usage: pnpm install:file-helper [absolute install directory]; `file-helper` in the stack's own
// directory when it is left out.
// Re-run it after every upgrade: the gate refuses a helper that is not the pinned one.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { pathsFor, stackDirOf } from "../infra/stack/config.ts"
import { stackEffects } from "../infra/stack/effects.ts"
import { recordHelperSource } from "../infra/stack/helper-source.ts"
import {
  pinHelper,
  pinnedSettings,
  placeBinary,
  sourceRoot,
  stackCommand,
  type StackHere,
} from "./helper-install.ts"

export type FileHelperInstall = { path: string; sha256: string }

const BINARY = "eido-file-helper"

/** The binary name for a platform; Windows adds `.exe`. */
export function helperFileName(platform: NodeJS.Platform): string {
  return platform === "win32" ? `${BINARY}.exe` : BINARY
}

/**
 * Copies `source` into `installDir` and returns its location and SHA-256. Refuses a relative
 * directory, and on POSIX a directory that group or others can write, since the pin only covers
 * the file at rest (ADR 0006). On Windows the directory must get a gate/admin-only ACL instead.
 * The location is the one without links: the gate does not start with a helper behind a link. When
 * `pin` throws, the helper from before is back.
 */
export function installFileHelper(
  source: string,
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  pin: (install: FileHelperInstall) => void = () => undefined
): FileHelperInstall {
  if (!path.isAbsolute(installDir))
    throw new Error("the install directory must be an absolute path")
  mkdirSync(installDir, { recursive: true, mode: 0o700 })
  if (platform !== "win32" && (statSync(installDir).mode & 0o022) !== 0)
    throw new Error(
      "the install directory is writable by group or others; fix its mode first"
    )
  const target = path.join(
    realpathSync.native(installDir),
    helperFileName(platform)
  )
  const sha256 = createHash("sha256").update(readFileSync(source)).digest("hex")
  const install = { path: target, sha256 }
  placeBinary(source, target, 0o700, () => pin(install))
  return install
}

export const pins = (install: FileHelperInstall): Record<string, string> => ({
  EIDO_FILE_HELPER_PATH: install.path,
  EIDO_FILE_HELPER_SHA256: install.sha256,
})

/** The environment lines the gate reads (see docs/local-files.md). */
export const pinLines = (install: FileHelperInstall): string =>
  Object.entries(pins(install))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")

/** Has the gate read the pin, or prints the lines when no stack here took them. The exit code. */
export function finish(
  here: Pick<StackHere, "stack">,
  install: FileHelperInstall,
  pinned: boolean,
  out: (line: string) => void
): number {
  if (!pinned) {
    out(pinLines(install))
    return 0
  }
  out("ok: the folder helper is installed. Starting eido again so it uses it.")
  return here.stack(["reload"])
}

/** Where the helper goes: the directory given, else one of its own beside the stack's data. */
export function installDirOf(
  args: readonly string[],
  { platform, env, home }: Pick<StackHere, "platform" | "env" | "home">
): string {
  if (args.length > 1)
    throw new Error(
      "usage: install-file-helper.ts [absolute install directory]"
    )
  return (
    args[0] ??
    pathsFor(platform).join(stackDirOf(platform, env, home), "file-helper")
  )
}

/** What cargo is asked, and where the binary is then, wherever this Mac's cargo usually builds. */
export function cargoBuild(
  crate: string,
  platform: NodeJS.Platform
): { args: string[]; built: string } {
  const target = path.join(crate, "target")
  return {
    args: [
      "build",
      "--release",
      "--locked",
      "--manifest-path",
      path.join(crate, "Cargo.toml"),
      "--target-dir",
      target,
    ],
    built: path.join(target, "release", helperFileName(platform)),
  }
}

function main(): number {
  const checkout = path.resolve(import.meta.dirname, "..")
  const stack = stackEffects()
  const installDir = installDirOf(process.argv.slice(2), stack)
  pinnedSettings(stack)
  const root = sourceRoot(checkout, stack)
  const crate = path.join(root, "packages/gate/native/file-helper")
  const { args, built } = cargoBuild(crate, process.platform)
  const build = spawnSync("cargo", args, { stdio: "inherit" })
  if (build.status !== 0) throw new Error("cargo build failed")
  let pinned = false
  const install = installFileHelper(
    built,
    installDir,
    process.platform,
    (made) => {
      pinned = pinHelper(stack, pins(made))
    }
  )
  recordHelperSource(install.path, root, "eido-file-helper")
  return finish({ stack: stackCommand(checkout) }, install, pinned, (line) =>
    console.log(line)
  )
}

if (import.meta.main) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
