import { validateGatePassSettings } from "@eido/schemas"
import type { GatePassSettings } from "@eido/schemas"
import { canonicalize } from "../canonical"
import { ownerTable } from "../owner-table"

/** What each vendor key read from Pass needs signed (ADR 0021). Off until the owner signs one. */
export const PASS_TARGET = "proton-pass"

function problem(settings: GatePassSettings): string | undefined {
  const vendors = settings.keys.map((key) => key.vendor)
  if (new Set(vendors).size !== vendors.length)
    return "a vendor is listed twice"
  if (settings.token === "remove" && settings.keys.length > 0)
    return "the token is being removed, so no key can be read from Pass"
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
  // The same keys or fewer, each exactly as signed; the token may go, never change.
  narrower: (before, after) => {
    const kept = new Set(before.keys.map((key) => canonicalize(key)))
    return (
      after.token !== "set" &&
      (after.token === "remove" ||
        after.tokenExpiresOn === before.tokenExpiresOn) &&
      after.keys.every((key) => kept.has(canonicalize(key)))
    )
  },
  empty: { token: "keep", keys: [] },
})
