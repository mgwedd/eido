import { chmod, mkdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { installFileHelperCopy } from "../files/file-helper-copy"
import type { FileHelperCopy } from "../files/file-helper-copy"
import { assertFileHelperInstall } from "../files/file-install"

/** Under the gate's data directory: the private copy of the CLI and its session files. */
export const PASS_DIR = "proton-pass"

/** The owner's pinned `pass-cli`, or undefined when none is set. Throws on half a setting. */
export function passCliConfig(
  env: Readonly<Record<string, string | undefined>>
): { path: string; sha256: string } | undefined {
  const path = env["EIDO_PASS_CLI_PATH"] ?? ""
  const sha256 = env["EIDO_PASS_CLI_SHA256"] ?? ""
  if (path === "" && sha256 === "") return undefined
  if (path === "" || sha256 === "")
    throw new Error(
      "EIDO_PASS_CLI_PATH and EIDO_PASS_CLI_SHA256 must be set together"
    )
  if (!isAbsolute(path))
    throw new Error("EIDO_PASS_CLI_PATH must be an absolute path")
  if (!/^[a-f0-9]{64}$/.test(sha256))
    throw new Error("EIDO_PASS_CLI_SHA256 must be a lowercase SHA-256 pin")
  return { path, sha256 }
}

/**
 * Installs the gate's private copy of the pinned CLI, the way it does the file helper's (#903).
 * Undefined when the file is missing, is not the owner's own regular executable, or no longer has
 * the pinned bytes: the gate then runs without Pass.
 */
export async function installPassCli(
  source: { path: string; sha256: string },
  directory: string
): Promise<FileHelperCopy | undefined> {
  try {
    await assertFileHelperInstall(source.path)
    // Its own directory: a new copy removes the copies an earlier gate left beside it.
    const parent = join(directory, "bin")
    await mkdir(parent, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
    await chmod(parent, 0o700)
    return await installFileHelperCopy(source, parent)
  } catch {
    return undefined
  }
}
