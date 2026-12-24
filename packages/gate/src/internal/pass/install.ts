import { chmod, mkdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { PASS_MANAGER_NAMES, PASS_MANAGERS } from "@eido/schemas"
import type { PassManager } from "@eido/schemas"
import { installFileHelperCopy } from "../files/file-helper-copy"
import type { FileHelperCopy } from "../files/file-helper-copy"
import { assertFileHelperInstall } from "../files/file-install"

/** Under the gate's data directory, per manager: the private copy of its command and its session. */
export const PASS_DIRS: Readonly<Record<PassManager, string>> = {
  proton_pass: "proton-pass",
  onepassword: "onepassword",
  bitwarden: "bitwarden",
}

type Pinned = { path: string; sha256: string }
/** The managers whose command the Mac names. */
export type PassCommands = Readonly<Partial<Record<PassManager, Pinned>>>

/** The owner's pinned commands. Throws on half a setting. */
export function passCommandsConfig(
  env: Readonly<Record<string, string | undefined>>
): PassCommands {
  const commands: Partial<Record<PassManager, Pinned>> = {}
  for (const manager of PASS_MANAGER_NAMES) {
    const { pathEnv, sha256Env } = PASS_MANAGERS[manager]
    const path = env[pathEnv] ?? ""
    const sha256 = env[sha256Env] ?? ""
    if (path === "" && sha256 === "") continue
    if (path === "" || sha256 === "")
      throw new Error(`${pathEnv} and ${sha256Env} must be set together`)
    if (!isAbsolute(path))
      throw new Error(`${pathEnv} must be an absolute path`)
    if (!/^[a-f0-9]{64}$/.test(sha256))
      throw new Error(`${sha256Env} must be a lowercase SHA-256 pin`)
    commands[manager] = { path, sha256 }
  }
  return commands
}

/**
 * Installs the gate's private copy of a pinned command, the way it does the file helper's (#903).
 * Undefined when the file is missing, is not the owner's own regular executable, or no longer has
 * the pinned bytes: the gate then runs without that manager.
 */
export async function installPassCommand(
  source: Pinned,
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
