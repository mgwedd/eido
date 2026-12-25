// Builds the gate's confined file helper, installs it into a directory only the gate's user can
// write, and pins it in the stack's settings (ADR 0006, "Provenance"; #463). Where no stack is set up,
// or the plane split runs the gate, it prints the pin for the gate's configuration instead.
// Usage: pnpm install:file-helper [absolute install directory]; `file-helper` in the stack's own
// directory when it is left out.
// Re-run it after every upgrade: the gate refuses a helper that is not the pinned one.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
} from "node:fs"
import path from "node:path"
import { pathsFor, stackDirOf } from "../infra/stack/config.ts"
import { stackEffects } from "../infra/stack/effects.ts"
import { recordHelperSource } from "../infra/stack/helper-source.ts"
import {
  pinHelper,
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
 * The location is the one without links: the gate does not start with a helper behind a link.
 */
export function installFileHelper(
  source: string,
  installDir: string,
  platform: NodeJS.Platform = process.platform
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
  // Copy beside the target and rename, so the gate never sees a half-written binary.
  const staged = `${target}.new`
  copyFileSync(source, staged)
  if (platform !== "win32") chmodSync(staged, 0o700)
  renameSync(staged, target)
  const sha256 = createHash("sha256").update(readFileSync(target)).digest("hex")
  return { path: target, sha256 }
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

/** Pins the installed helper and has the gate read it, or prints the lines. The exit code. */
export function finish(
  here: StackHere,
  install: FileHelperInstall,
  out: (line: string) => void
): number {
  if (!pinHelper(here, pins(install))) {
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

function main(): number {
  const checkout = path.resolve(import.meta.dirname, "..")
  const stack = stackEffects()
  const installDir = installDirOf(process.argv.slice(2), stack)
  const root = sourceRoot(checkout, stack)
  const crate = path.join(root, "packages/gate/native/file-helper")
  const build = spawnSync(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--manifest-path",
      path.join(crate, "Cargo.toml"),
    ],
    { stdio: "inherit" }
  )
  if (build.status !== 0) throw new Error("cargo build failed")
  const built = path.join(
    crate,
    "target/release",
    helperFileName(process.platform)
  )
  const install = installFileHelper(built, installDir)
  recordHelperSource(install.path, root, "eido-file-helper")
  return finish({ ...stack, stack: stackCommand(checkout) }, install, (line) =>
    console.log(line)
  )
}

if (import.meta.main) process.exitCode = main()
