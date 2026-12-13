// Builds the Eido Helper (apps/helper, EventKit for Apple Calendar and Reminders), installs it
// where the gate can run it, and prints the two gate settings that pin it (apps/helper/README.md,
// "Build and permission setup"). Without them the gate has no Apple runner, so
// `pnpm stack:gate connect apple-eventkit` cannot check the connector.
// Usage: node scripts/install-eventkit-helper.ts [absolute install directory]
// The directory defaults to the dev stack's, ~/Library/Application Support/eido-dev/helper.
// Re-run it after every Helper change: the printed pin changes and the gate refuses the old one,
// and macOS ties the Calendars and Reminders grant to the exact binary.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

export type EventKitHelperInstall = { path: string; sha256: string }

export const HELPER_BINARY = "eido-helper"

/** The dev stack's install directory, the one apps/helper/README.md names. */
export function defaultInstallDir(home: string): string {
  return path.join(home, "Library/Application Support/eido-dev/helper")
}

/**
 * Copies `source` into `installDir` as `eido-helper`, mode 0500, and returns its location and
 * SHA-256. Refuses a relative directory and one that group or others can write: the gate refuses
 * such a Helper anyway (runner.ts), and the pin only covers the file at rest.
 */
export function installEventKitHelper(
  source: string,
  installDir: string
): EventKitHelperInstall {
  if (!path.isAbsolute(installDir))
    throw new Error("the install directory must be an absolute path")
  mkdirSync(installDir, { recursive: true, mode: 0o700 })
  if ((statSync(installDir).mode & 0o022) !== 0)
    throw new Error(
      "the install directory is writable by group or others; fix its mode first"
    )
  const target = path.join(installDir, HELPER_BINARY)
  // Copy beside the target and rename, so the gate never runs a half-written binary. A staged
  // copy left by an earlier failed run is read-only, so remove it first.
  const staged = `${target}.new`
  rmSync(staged, { force: true })
  copyFileSync(source, staged)
  chmodSync(staged, 0o500)
  renameSync(staged, target)
  const sha256 = createHash("sha256").update(readFileSync(target)).digest("hex")
  return { path: target, sha256 }
}

/** The stack.env lines the gate reads. Quoted, because the default path has a space. */
export function pinLines(install: EventKitHelperInstall): string {
  return `EIDO_EVENTKIT_HELPER="${install.path}"\nEIDO_EVENTKIT_HELPER_SHA256=${install.sha256}`
}

/** Where the stack keeps `stack.env`: `EIDO_STACK_DIR`, else the dev stack's directory. */
export function stackEnvPath(
  home: string,
  env: Readonly<Record<string, string | undefined>>
): string {
  const dir =
    env.EIDO_STACK_DIR ??
    path.join(home, "Library/Application Support/eido-dev")
  return path.join(dir, "stack.env")
}

/** The steps printed after the pin lines. */
export function nextSteps(stackEnv: string): string {
  return [
    "",
    "Next:",
    `1. Put the two lines above in ${stackEnv}, replacing any older ones.`,
    "2. Restart the stack, then run: pnpm stack:gate connect apple-eventkit",
    "",
    "Do not run the Helper with --authorize from a terminal: macOS credits that grant to the terminal app, not to the gate (#1259).",
  ].join("\n")
}

function main(): void {
  if (process.platform !== "darwin")
    throw new Error("the Eido Helper uses EventKit and builds on macOS only")
  if (process.argv.length > 3)
    throw new Error(
      "usage: install-eventkit-helper.ts [absolute install directory]"
    )
  const installDir = process.argv[2] ?? defaultInstallDir(homedir())
  const root = path.resolve(import.meta.dirname, "..")
  const pkg = path.join(root, "apps/helper")
  const build = spawnSync(
    "swift",
    ["build", "--package-path", pkg, "-c", "release"],
    { stdio: "inherit" }
  )
  if (build.status !== 0) throw new Error("swift build failed")
  const install = installEventKitHelper(
    path.join(pkg, ".build/release", HELPER_BINARY),
    installDir
  )
  console.log(pinLines(install))
  console.error(nextSteps(stackEnvPath(homedir(), process.env)))
}

if (import.meta.main) {
  try {
    main()
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
