import { validateGatePassSettings } from "@eido/schemas"
import type { GatePassSettings } from "@eido/schemas"
import { canonicalize } from "../canonical"
import { ownerTable } from "../owner-table"
import { BITWARDEN_FIELD } from "./bws-cli"
import { managerOf } from "./reader"

/**
 * What reading a vendor key from the owner's password manager needs signed (ADR 0021). Off until
 * they sign one. The names say Proton Pass because rows are signed for them: it was the first.
 */
export const PASS_TARGET = "proton-pass"

/**
 * What `op` reads as a field name, or a section and a field. Anything else in a reference has a
 * meaning of its own, such as `?attribute=otp`, which would read a sign-in code.
 */
const ONEPASSWORD_FIELD = /^[\w. -]+(\/[\w. -]+)?$/

function problem(settings: GatePassSettings): string | undefined {
  const vendors = settings.keys.map((key) => key.vendor)
  if (new Set(vendors).size !== vendors.length)
    return "a vendor is listed twice"
  const manager = managerOf(settings)
  if (
    manager === "onepassword" &&
    settings.keys.some((key) => !ONEPASSWORD_FIELD.test(key.field))
  )
    return "a 1Password field can have letters, digits, spaces, dots, dashes and underscores, and one slash after a section; use the field's id instead"
  if (
    manager === "bitwarden" &&
    settings.keys.some((key) => key.field !== BITWARDEN_FIELD)
  )
    return `a Bitwarden secret has one field, "${BITWARDEN_FIELD}"`
  if (settings.token === "remove" && settings.keys.length > 0)
    return "the token is being removed, so no key can be read with it"
  if (settings.token === "remove" && settings.tokenExpiresOn !== undefined)
    return "the token is being removed, so it has no expiry"
  if (
    settings.tokenExpiresOn !== undefined &&
    new Date(`${settings.tokenExpiresOn}T00:00:00Z`).toJSON()?.slice(0, 10) !==
      settings.tokenExpiresOn
  )
    return "the expiry is not a real date"
  return undefined
}

export const passSettings = ownerTable<GatePassSettings>({
  target: PASS_TARGET,
  table: "approved_proton_pass",
  action: "pass.settings.changed",
  validate: validateGatePassSettings,
  problem,
  // The same manager, and the same keys or fewer, each exactly as signed; the token may go, never
  // change.
  narrower: (before, after) => {
    const kept = new Set(before.keys.map((key) => canonicalize(key)))
    return (
      managerOf(after) === managerOf(before) &&
      after.token !== "set" &&
      (after.token === "remove" ||
        after.tokenExpiresOn === before.tokenExpiresOn) &&
      after.keys.every((key) => kept.has(canonicalize(key)))
    )
  },
  empty: { token: "keep", keys: [] },
})
