// The part of the first setup only a terminal can do (#625, ADR 0025), safe to run again at any
// point: eido's own keychain, and `stack.env` with what eido can work out by itself. It asks one
// thing, the keychain's password, and only while eido cannot open the keychain by itself. Everything
// else is a step in the app. The password goes from the terminal to `security` and never passes
// through this process, its arguments or its environment (keychain-unlock.ts). On Windows and Linux
// it points the gate at the development file vault, since there is no production vault there (ADR
// 0013). In split plane mode (EIDO_STACK_PLANE=split, #795) it writes the settings alone.
import {
  pathsFor,
  planeOf,
  stackDirOf,
  type Env,
  type Platform,
} from "./config.ts"
import {
  createKeychain,
  storedProbeArgs,
  storePassphrase,
  type StoreDeps,
} from "./keychain-unlock.ts"
import type { Exec } from "./ports.ts"
import {
  writeStackSettings,
  type SettingsFiles,
  type StackSettings,
} from "./settings.ts"

export type SetupDeps = {
  platform: Platform
  /** The environment with stack.env applied. */
  env: Env
  home: string
  exec: Exec
  /** Runs a command with the terminal inherited; resolves with its exit code. */
  interactive: (
    command: string,
    args: readonly string[],
    options?: { cwd?: string; env?: Record<string, string> }
  ) => Promise<number>
  files: SettingsFiles & { setMode: (path: string, mode: number) => void }
  out: (line: string) => void
  err: (line: string) => void
}

/** The keychain setup creates on macOS when EIDO_GATE_KEYCHAIN_PATH is not set. */
export const defaultKeychainPath = (home: string): string =>
  pathsFor("darwin").join(
    home,
    "Library",
    "Keychains",
    "eido",
    "eido.keychain-db"
  )

/** The development file vault setup points the gate at on Windows and Linux (ADR 0013). */
export const defaultVaultFile = (
  platform: Platform,
  env: Env,
  home: string
): string =>
  pathsFor(platform).join(stackDirOf(platform, env, home), "gate", "vault.json")

const set = (env: Env, key: string): string | undefined => {
  const value = env[key]
  return value === undefined || value === "" ? undefined : value
}

/**
 * Whether `path` is what is left of the keychain's usual path in a settings file that was cut short:
 * then the keychain is where eido made it.
 */
export const isCutShort = (path: string, home: string): boolean =>
  path !== defaultKeychainPath(home) &&
  defaultKeychainPath(home).startsWith(path)

/** Creates the keychain, or makes sure eido can open the one there is; false when it could not. */
async function ensureKeychain(
  deps: SetupDeps,
  settings: StackSettings,
  directoryOf: Parameters<typeof storePassphrase>[1]
): Promise<boolean> {
  const named = set(deps.env, "EIDO_GATE_KEYCHAIN_PATH")
  const configured =
    named !== undefined && isCutShort(named, deps.home) ? undefined : named
  const path = configured ?? defaultKeychainPath(deps.home)
  const stat = deps.files.stat(path)
  if (stat === undefined) {
    if (path !== defaultKeychainPath(deps.home)) {
      deps.err(
        `FAIL: EIDO_GATE_KEYCHAIN_PATH names ${path}, which does not exist. Put that keychain back, or take the line out of stack.env and run this again: then eido makes one at ${defaultKeychainPath(deps.home)}`
      )
      return false
    }
    deps.files.ensurePrivateDir(pathsFor("darwin").dirname(path))
    deps.out(
      "eido keeps your sign-ins in a keychain of its own. Choose a new password for it, and save it in your password manager."
    )
    if ((await createKeychain(deps, path)) !== 0) return false
  } else {
    if (stat.isFile && (stat.mode & 0o777) !== 0o600) {
      deps.files.setMode(path, 0o600)
      deps.out("Made eido's keychain readable by you alone.")
    }
    const stored = await deps.exec("security", storedProbeArgs(deps.home, path))
    if (stored.code !== 0) {
      deps.out(
        "eido cannot open its keychain by itself yet. Type its password once more."
      )
      const store: StoreDeps = {
        ...deps,
        env: { ...deps.env, EIDO_GATE_KEYCHAIN_PATH: path },
      }
      if ((await storePassphrase(store, directoryOf)) !== 0) return false
    }
  }
  if (configured === undefined) settings.EIDO_GATE_KEYCHAIN_PATH = path
  deps.out("ok: eido's keychain is there, and eido opens it by itself")
  return true
}

/** Off macOS: the development file vault (ADR 0013), unless the environment or stack.env names one. */
function ensureDevVault(deps: SetupDeps, settings: StackSettings): void {
  const file =
    set(deps.env, "EIDO_GATE_VAULT_FILE") ??
    defaultVaultFile(deps.platform, deps.env, deps.home)
  if (set(deps.env, "EIDO_DEV_VAULT") === undefined)
    settings.EIDO_DEV_VAULT = "1"
  if (set(deps.env, "EIDO_GATE_VAULT_FILE") === undefined) {
    deps.files.ensurePrivateDir(pathsFor(deps.platform).dirname(file))
    settings.EIDO_GATE_VAULT_FILE = file
  }
  deps.out(
    `vault: development file vault at ${file}; there is no production vault off macOS (ADR 0013)`
  )
}

/** Returns 0 when the vault is ready and stack.env is written. */
export async function runSetup(
  deps: SetupDeps,
  settingsPath: string,
  fileSettings: StackSettings,
  directoryOf?: Parameters<typeof storePassphrase>[1]
): Promise<number> {
  const settings: StackSettings = { ...fileSettings }
  if (planeOf(deps.env) === "split")
    // The plane's gate owns its keychain under _eidogate (`host keychain set`, #823); nothing of
    // the gate's is created or named under the owner's account.
    deps.out(
      "keychain: the plane's gate keychain is created by `host keychain set`; none was created under your account (infra/plane-split.md)"
    )
  else if (deps.platform === "darwin") {
    if (!(await ensureKeychain(deps, settings, directoryOf))) {
      deps.err("Run this again to go on from here.")
      return 1
    }
  } else ensureDevVault(deps, settings)
  writeStackSettings(deps.files, settingsPath, settings, deps.platform)
  deps.out(`ok: settings are in ${settingsPath}`)
  return 0
}
