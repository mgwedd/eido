// Whether an installed helper was built from the sources this eido has. Each installer writes the
// hash of what it built beside the binary; the doctor compares it with the sources here. A helper
// that lags behind answers in an older shape, which shows as a connection that fails for no reason.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** What each helper is built from, relative to the repo root. Tests are left out: they build nothing. */
export const HELPER_SOURCES = {
  "eido-helper": [
    "apps/helper/Package.swift",
    "apps/helper/Info.plist",
    "apps/helper/Sources/EidoHelperKit",
    "apps/helper/Sources/eido-helper",
  ],
  "eido-messages-reader": [
    "apps/helper/Package.swift",
    "apps/helper/Sources/EidoMessagesReaderKit",
    "apps/helper/Sources/eido-messages-reader",
  ],
  "eido-file-helper": [
    "packages/gate/native/file-helper/Cargo.toml",
    "packages/gate/native/file-helper/Cargo.lock",
    "packages/gate/native/file-helper/rust-toolchain.toml",
    "packages/gate/native/file-helper/src",
  ],
} as const
export type HelperName = keyof typeof HELPER_SOURCES

function filesUnder(root: string, path: string): string[] {
  if (!statSync(join(root, path)).isDirectory()) return [path]
  return readdirSync(join(root, path))
    .sort()
    .flatMap((name) => filesUnder(root, `${path}/${name}`))
}

/** One hash over every source file's name and content, in a fixed order. */
export function helperSourceHash(repoRoot: string, helper: HelperName): string {
  const hash = createHash("sha256")
  for (const path of HELPER_SOURCES[helper])
    for (const file of filesUnder(repoRoot, path)) {
      const content = readFileSync(join(repoRoot, file))
      hash.update(`${file}\0${content.length}\0`).update(content)
    }
  return hash.digest("hex")
}

/** Where an installer records what it built `binary` from. */
export const sourceRecordPath = (binary: string): string => `${binary}.source`

/** Records that `binary` was just built from the sources in `repoRoot`. */
export function recordHelperSource(
  binary: string,
  repoRoot: string,
  helper: HelperName
): void {
  writeFileSync(
    sourceRecordPath(binary),
    `${helperSourceHash(repoRoot, helper)}\n`,
    { mode: 0o600 }
  )
}
