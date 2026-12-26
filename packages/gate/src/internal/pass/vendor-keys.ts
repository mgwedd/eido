import type { DatabaseSync } from "node:sqlite"
import type {
  GatePassCheck,
  InferenceVendor,
  PassKeyReference,
  PassManager,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import type { Seen } from "../health/seen"
import { vendorKeyEntry } from "../inference/vendor-key"
import type { Vault } from "../vault/vault"
import { managerOf, PassError } from "./reader"
import type { PassReaders } from "./reader"
import { passSettings } from "./settings"

// Where a model vendor's API key comes from for one call (ADR 0021): the item the owner signed in
// their password manager, or the gate's vault when they signed none for that vendor. The two never
// stand in for each other: once a vendor is read from the manager, a failure there means no key,
// not an older one.

/**
 * The same rule as a key typed on the settings page, printable and no spaces, and never the seed
 * of a sign-in code, which a manager can keep in a field beside a key.
 */
const API_KEY = /^(?!otpauth:)[!-~]{8,512}$/i

type CheckStatus = GatePassCheck["results"][number]["status"]

export type VendorKeySource = {
  db: DatabaseSync
  vault?: Vault
  pass?: PassReaders
  /** Keeps how the last read of each key went. */
  seen?: Pick<Seen, "pass">
}

const reasonFor = (vendor: InferenceVendor) =>
  `eido gate: the ${vendor} API key, for a model call`

/** Reads one signed reference and writes its audit row: which reference and a word, never the value. */
async function readKey(
  { db, pass, seen }: VendorKeySource,
  manager: PassManager,
  reference: PassKeyReference,
  reason: string
): Promise<{ status: CheckStatus; key?: string }> {
  let found: { status: CheckStatus; key?: string }
  const reader = pass?.[manager]
  if (reader === undefined) found = { status: "cli_unavailable" }
  else
    try {
      const key = await reader.read(reference, reason)
      found = API_KEY.test(key)
        ? { status: "ok", key }
        : { status: "not_a_key" }
    } catch (error) {
      found = {
        status: error instanceof PassError ? error.code : "not_readable",
      }
    }
  seen?.pass.set(reference.vendor, found.status)
  append(db, {
    actor: "gate",
    action: "pass.read",
    target: reference.vendor,
    detailHash: payloadHash({
      referenceHash: payloadHash(reference),
      status: found.status,
    }),
  })
  return found
}

/** The key for one call to `vendor`, or undefined when there is none to use. */
export async function vendorKey(
  source: VendorKeySource,
  vendor: InferenceVendor
): Promise<string | undefined> {
  // A settings row that does not verify throws, and the caller then has no key.
  const settings = passSettings.approved(source.db)
  const reference = settings.keys.find((entry) => entry.vendor === vendor)
  if (reference === undefined) return source.vault?.get(vendorKeyEntry(vendor))
  return (
    await readKey(source, managerOf(settings), reference, reasonFor(vendor))
  ).key
}

/** The vendors read from the password manager. None when the settings do not verify, since no key is read then. */
export function passVendors(db: DatabaseSync): ReadonlySet<InferenceVendor> {
  try {
    return new Set(passSettings.approved(db).keys.map((entry) => entry.vendor))
  } catch {
    return new Set()
  }
}

/** Reads every signed reference once and says, in a word each, how it went. */
export async function checkPassKeys(
  source: VendorKeySource
): Promise<GatePassCheck> {
  const results: GatePassCheck["results"] = []
  const settings = passSettings.approved(source.db)
  for (const reference of settings.keys) {
    const { status } = await readKey(
      source,
      managerOf(settings),
      reference,
      `eido gate: testing that the ${reference.vendor} API key can be read`
    )
    results.push({ vendor: reference.vendor, status })
  }
  return { results }
}
