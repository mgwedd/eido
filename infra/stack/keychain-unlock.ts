// The login stack's gate keychain unlock (#1380). The owner's login keychain holds the gate
// keychain's passphrase; a zsh launcher reads it and pipes it into the gate's stdin, where the gate
// unlocks its own keychain and turns auto-lock off (#821). `stack:keychain` stores it, asking at a
// hidden prompt. The passphrase stays in zsh: it is never in this process, an argument, the
// environment or a file. `security` gets it on stdin (`security -i`) from the `print` builtin.
// The plane split has its own item and launcher (host/gate-launcher.ts).
import { realpathSync } from "node:fs"
import { posix } from "node:path"

import type { Platform, ProcessSpec } from "./config.ts"
import type { FileStat } from "./settings.ts"

/** The login keychain item's service; its account is the gate keychain's path. */
export const UNLOCK_SERVICE = "com.eido.stack.gate-keychain-unlock"
export const SECURITY = "/usr/bin/security"
const ZSH = "/bin/zsh"
/** A `security -i` line holds 4095 bytes, and the password check carries the passphrase twice. */
const MAX_PASSPHRASE = 256

export const loginKeychain = (home: string): string =>
  posix.join(home, "Library", "Keychains", "login.keychain-db")

/** Attributes only: this never reads the item's data and never prompts. */
export const storedProbeArgs = (home: string, keychain: string): string[] => [
  "find-generic-password",
  "-s",
  UNLOCK_SERVICE,
  "-a",
  keychain,
  loginKeychain(home),
]

/**
 * zsh, not /bin/sh: zsh runs the last command of a pipeline in the shell itself, so `... | exec`
 * replaces the launcher with the gate and the stack's pid stays the gate's. With no readable item
 * the gate starts with no stdin and no unlock setting, as without this launcher.
 */
export const LAUNCH_SCRIPT = [
  "set -u",
  "ulimit -c 0",
  "security=$1 service=$2 account=$3 login=$4",
  "shift 4",
  'if pass=$("$security" find-generic-password -s "$service" -a "$account" -w "$login" </dev/null 2>/dev/null) && [[ -n "$pass" ]]; then',
  "  export EIDO_GATE_KEYCHAIN_UNLOCK=stdin",
  '  print -rn -- "$pass" | exec "$@"',
  "else",
  '  exec "$@" </dev/null',
  "fi",
].join("\n")

/**
 * `spec` as the login stack's prod starts it: the gate with a Keychain vault, on macOS, runs
 * through the launcher; everything else is returned as it is. The plane does not use this.
 */
export function withKeychainUnlock(
  spec: ProcessSpec,
  input: { platform: Platform; home: string; security?: string }
): ProcessSpec {
  const keychain = spec.env["EIDO_GATE_KEYCHAIN_PATH"] ?? ""
  if (spec.name !== "gate" || input.platform !== "darwin" || keychain === "")
    return spec
  return {
    ...spec,
    command: ZSH,
    args: [
      "-f",
      "-c",
      LAUNCH_SCRIPT,
      "eido-gate-unlock",
      input.security ?? SECURITY,
      UNLOCK_SERVICE,
      keychain,
      loginKeychain(input.home),
      spec.command,
      ...spec.args,
    ],
  }
}

/** What both scripts begin with. Arguments: security, gate keychain, login keychain, service. */
const SCRIPT_START = [
  "set -u",
  "umask 077",
  "ulimit -c 0",
  "export LC_ALL=C",
  "security=$1 keychain=$2 login=$3 service=$4",
  'fail() { print -u2 -r -- "stack:keychain: $1"; exit 1 }',
  // A backslash or a double quote is escaped for `security -i`'s own line splitter.
  'quote() { REPLY=${1//\\\\/\\\\\\\\}; REPLY="\\"${REPLY//\\"/\\\\\\"}\\"" }',
  'run() { print -r -- "$1" | "$security" -i >/dev/null }',
]

/** Refuses a passphrase `security` would not take or give back whole, then quotes what is used below. */
const CHECK_PASSPHRASE = [
  "[[ -n \"$pass\" ]] || fail 'The passphrase is empty. Nothing changed.'",
  `(( \${#pass} <= ${MAX_PASSPHRASE} )) || fail 'The passphrase is longer than ${MAX_PASSPHRASE} characters. Nothing changed.'`,
  // `find-generic-password -w` prints any other byte as hex, which the gate would get instead.
  "[[ \"$pass\" != *[^\\ -~]* ]] || fail 'Use printable ASCII only. Nothing changed.'",
  'quote "$pass"; p=$REPLY',
  'quote "$keychain"; k=$REPLY',
  'quote "$login"; l=$REPLY',
  'quote "$security"; t=$REPLY',
]

const KEEP_OPEN = [
  "run \"set-keychain-settings $k\" || fail 'Auto-lock could not be turned off. Nothing was stored.'",
  "run \"add-generic-password -U -a $k -s $service -T $t -w $p $l\" || fail 'Auto-lock is off until the next lock or reboot, but the passphrase was not stored in the login keychain.'",
]

/**
 * The passphrase is checked by a password change to the same value, which fails on a wrong one and
 * changes nothing, before anything is unlocked or stored. Only the gate keychain's settings are
 * changed.
 */
export const STORE_SCRIPT = [
  ...SCRIPT_START,
  "print -u2 -n -r -- 'Gate keychain passphrase: '",
  "IFS= read -rs pass || fail 'No passphrase was read. Nothing changed.'",
  "print -u2",
  ...CHECK_PASSPHRASE,
  "run \"set-keychain-password -o $p -p $p $k\" || fail 'The gate keychain did not accept that passphrase. Nothing changed.'",
  "run \"unlock-keychain -p $p $k\" || fail 'The gate keychain could not be unlocked. Nothing was stored.'",
  ...KEEP_OPEN,
  "print -r -- 'Stored in your login keychain. The gate keychain is unlocked with auto-lock off; the next pnpm stack:prod unlocks it by itself.'",
].join("\n")

/**
 * The first setup's one question: a new passphrase, typed twice. It creates the gate keychain with
 * it and stores it as STORE_SCRIPT does, so nothing asks for it again. A keychain that is there is
 * never touched.
 */
export const CREATE_SCRIPT = [
  ...SCRIPT_START,
  "[[ ! -e \"$keychain\" ]] || fail 'There is a keychain already. Nothing changed.'",
  "print -u2 -n -r -- 'New password for the keychain: '",
  "IFS= read -rs pass || fail 'No password was read. Nothing changed.'",
  "print -u2",
  ...CHECK_PASSPHRASE,
  "print -u2 -n -r -- 'The same once more: '",
  "IFS= read -rs again || fail 'No password was read. Nothing changed.'",
  "print -u2",
  '[[ "$pass" == "$again" ]] || fail \'The two were not the same. Nothing changed.\'',
  "run \"create-keychain -p $p $k\" || fail 'The keychain could not be created.'",
  "chmod 600 \"$keychain\" || fail 'The keychain was created, but is not private to you.'",
  ...KEEP_OPEN,
  "print -r -- 'Created, and stored in your login keychain, so eido opens it by itself.'",
].join("\n")

export type StoreDeps = {
  platform: Platform
  env: Readonly<Record<string, string | undefined>>
  home: string
  files: { stat: (path: string) => FileStat | undefined }
  interactive: (command: string, args: readonly string[]) => Promise<number>
  err: (line: string) => void
}

/** The real directory of `path`, so a symlinked or differently cased directory is seen through. */
function realDirectory(path: string): string | undefined {
  try {
    return realpathSync(posix.dirname(path))
  } catch {
    return undefined
  }
}

/**
 * Why the passphrase of `keychain` may not be stored, or undefined. A keychain directly in a
 * Keychains folder is the login or System keychain's place (the gate refuses it too, #821): its
 * auto-lock must never be turned off.
 */
export function storeRefusal(
  deps: Pick<StoreDeps, "platform" | "env" | "home" | "files">,
  directoryOf: (path: string) => string | undefined = realDirectory
): string | undefined {
  if (deps.platform !== "darwin") return "stack:keychain is macOS only"
  if (deps.env["EIDO_STACK_PLANE"] === "split")
    return "EIDO_STACK_PLANE=split: the plane's gate keychain has its own item (`host keychain`, infra/plane-split.md)"
  const path = deps.env["EIDO_GATE_KEYCHAIN_PATH"] ?? ""
  // A line break would split a `security -i` line.
  if (!posix.isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path))
    return "EIDO_GATE_KEYCHAIN_PATH must be the absolute path of the gate keychain (pnpm stack:setup)"
  const stat = deps.files.stat(path)
  if (stat === undefined || !stat.isFile || (stat.mode & 0o077) !== 0)
    return `${path} must be a keychain file with no group or other permissions (pnpm stack:doctor)`
  const directory = directoryOf(path)?.toLowerCase()
  const system = [
    posix.join(deps.home, "Library", "Keychains"),
    "/Library/Keychains",
  ]
  if (
    directory === undefined ||
    system.some((root) => root.toLowerCase() === directory)
  )
    return `${path} is in the folder of the login or System keychain; the gate keychain belongs in a subfolder of its own (infra/keychain-vault.md)`
  return undefined
}

const runScript = (
  deps: Pick<StoreDeps, "home" | "interactive">,
  script: string,
  keychain: string
): Promise<number> =>
  deps.interactive(ZSH, [
    "-f",
    "-c",
    script,
    "eido-keychain",
    SECURITY,
    keychain,
    loginKeychain(deps.home),
    UNLOCK_SERVICE,
  ])

/** `pnpm stack:keychain`. */
export async function storePassphrase(
  deps: StoreDeps,
  directoryOf?: (path: string) => string | undefined
): Promise<number> {
  const refusal = storeRefusal(deps, directoryOf)
  if (refusal !== undefined) {
    deps.err(`FAIL: ${refusal}`)
    return 1
  }
  return await runScript(
    deps,
    STORE_SCRIPT,
    deps.env["EIDO_GATE_KEYCHAIN_PATH"] ?? ""
  )
}

/** Creates the gate keychain at `keychain`, asking for its new password in the terminal. */
export const createKeychain = (
  deps: Pick<StoreDeps, "home" | "interactive">,
  keychain: string
): Promise<number> => runScript(deps, CREATE_SCRIPT, keychain)
