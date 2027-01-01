// eido's own keychain (infra/keychain-vault.md), or the test file that stands in for it off macOS
// (ADR 0013). It reads the file's mode, the names of items and the keychain's lock settings; never a
// password.
import { fact } from "@eido/schemas"

import { storedProbeArgs } from "../keychain-unlock.ts"
import { defaultKeychainPath, isCutShort } from "../setup.ts"
import {
  reason,
  setting,
  type Found,
  type HostOptions,
  type HostProbe,
} from "./probe.ts"

export async function keychainFact(
  probe: HostProbe,
  options: Pick<HostOptions, "kind" | "unlocking"> & {
    /** Something of eido runs now, so a keychain that is locked is in the way now. */
    running: boolean
  }
): Promise<Found> {
  const found = (
    code: Parameters<typeof fact<"vault.keychain">>[1],
    technical: string,
    stopsStart = false
  ): Found => ({
    fact: fact("vault.keychain", code),
    technical,
    ...(stopsStart ? { stopsStart } : {}),
  })
  const path = setting(probe.env, "EIDO_GATE_KEYCHAIN_PATH")
  const usual = defaultKeychainPath(probe.home)
  if (
    (path === undefined || isCutShort(path, probe.home)) &&
    probe.files.stat(usual) !== undefined
  )
    return found(
      "not-named",
      `${usual} is there, and EIDO_GATE_KEYCHAIN_PATH ${path === undefined ? "is not set" : `says ${path}`}`,
      true
    )
  if (path === undefined)
    return found("missing", "EIDO_GATE_KEYCHAIN_PATH is not set", true)
  const stat = probe.files.stat(path)
  if (stat === undefined)
    return found("missing", `no keychain at ${path}`, true)
  if (!stat.isFile)
    return found("not-a-file", `${path} is not a regular file`, true)
  const mode = stat.mode & 0o777
  if (mode !== 0o600)
    return found(
      "wrong-mode",
      `${path} has mode ${mode.toString(8).padStart(4, "0")}, not 0600; run chmod 600 '${path}'`,
      true
    )
  const stored =
    (await probe.exec("security", storedProbeArgs(probe.home, path))).code === 0
  // Asking a locked keychain for its settings can put a password dialog on the Mac's screen. So a
  // start that opens the keychain itself does not ask, nor does the supervisor, which answers each
  // time the app looks: the gate reports a locked keychain by itself.
  // A start that does not open it (`stack:dev`) finds it as it is now, so there it is asked.
  const looking = options.kind === "look"
  const opensLater = options.kind === "full" && !options.running
  if (stored && (options.unlocking === true || looking || opensLater))
    return found("ready", `${path}: the gate unlocks it at start`)
  if (looking)
    return found(
      "no-passphrase",
      `${path}: no passphrase in the login keychain, so the gate cannot unlock it`
    )
  const info = await probe.exec("security", ["show-keychain-info", path])
  if (info.code !== 0)
    return found(
      "locked",
      `${path} is locked or unreadable: ${reason(info)}`,
      true
    )
  // `security` prints the settings to stderr: `Keychain "…" lock-on-sleep timeout=300s`.
  if (/" [^"\n]*(lock-on-sleep|timeout=)/.test(info.stderr + info.stdout))
    return found("can-lock", `${path} has auto-lock on`)
  return stored
    ? found("ready", `${path} is unlocked, mode 0600`)
    : found(
        "no-passphrase",
        `${path} is unlocked, and no passphrase is in the login keychain`
      )
}

/** Off macOS the gate has only the development file vault; there is no production vault (ADR 0013). */
export function testVaultFact(probe: HostProbe): Found {
  const file = setting(probe.env, "EIDO_GATE_VAULT_FILE")
  return probe.env["EIDO_DEV_VAULT"] === "1" && file !== undefined
    ? {
        fact: fact("vault.keychain", "test-vault"),
        technical: `development file vault at ${file}`,
      }
    : {
        fact: fact("vault.keychain", "missing"),
        technical:
          "no gate vault: EIDO_DEV_VAULT=1 with EIDO_GATE_VAULT_FILE is not set",
        stopsStart: true,
      }
}
