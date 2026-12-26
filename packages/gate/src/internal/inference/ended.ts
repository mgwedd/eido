import type { DatabaseSync } from "node:sqlite"
import { validateInferenceVendor } from "@eido/schemas"
import type { GateInferenceCapabilities, ValidationResult } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { ownerTable } from "../owner-table"
import { atomically } from "../transaction"

// The signed list that sent some kinds of work to an outside model before the access rules did
// (ADR 0012). The rules have no line that means the same: a route named a kind of work, and a rule
// names what may be read and by whom. So none was carried over, nothing is sent for one, and the
// owner is shown which ones ended until they say that they have seen it. The rows stay, verified
// against their signatures as they always were. No route writes them any more.

type Provider = "local" | "apple-on-device" | { vendor: string }

type OldRoutes = {
  buckets: {
    name: string
    kinds: string[]
    provider: Provider
    escalateTo?: Provider[]
  }[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isProvider = (value: unknown): value is Provider =>
  value === "local" ||
  value === "apple-on-device" ||
  (isRecord(value) && validateInferenceVendor(value["vendor"]).ok)

const isBucket = (value: unknown): value is OldRoutes["buckets"][number] =>
  isRecord(value) &&
  typeof value["name"] === "string" &&
  Array.isArray(value["kinds"]) &&
  value["kinds"].every((kind) => typeof kind === "string") &&
  isProvider(value["provider"]) &&
  (value["escalateTo"] === undefined ||
    (Array.isArray(value["escalateTo"]) &&
      value["escalateTo"].every(isProvider)))

const isRoutes = (value: unknown): value is OldRoutes =>
  isRecord(value) &&
  Array.isArray(value["buckets"]) &&
  value["buckets"].every(isBucket)

export const oldRoutes = ownerTable<OldRoutes>({
  target: "inference-routes",
  table: "approved_inference_routes",
  action: "inference.routes.changed",
  name: "inference routes",
  hashName: "routesHash",
  validate: (value): ValidationResult<OldRoutes> =>
    isRoutes(value)
      ? { ok: true, value }
      : { ok: false, errors: ["not a list of routes"] },
  // What the owner had already taken off the list stays off it. A route opens nothing any more, so
  // no more is asked of what is left than that it was on the signed list.
  narrower: (before, after) =>
    after.buckets.every(({ name }) =>
      before.buckets.some((bucket) => bucket.name === name)
    ),
  empty: { buckets: [] },
})

const partyOf = (provider: Provider): string[] =>
  provider === "local"
    ? []
    : [provider === "apple-on-device" ? "apple" : provider.vendor]

const dismissed = (db: DatabaseSync): boolean =>
  db.prepare("SELECT 1 FROM inference_ended_dismissed").get() !== undefined

/** The owner has seen which routes ended, so they are listed no more. */
export function dismissEndedRoutes(db: DatabaseSync): void {
  atomically(db, () => {
    if (dismissed(db)) return
    db.prepare(
      "INSERT INTO inference_ended_dismissed (singleton, dismissed_at) VALUES (1, ?)"
    ).run(new Date().toISOString())
    append(db, {
      actor: "owner",
      action: "inference.ended.dismissed",
      target: "inference-routes",
      detailHash: payloadHash({ dismissed: true }),
    })
  })
}

/** The routes that ended, until the owner clears the list. */
export function endedRoutes(
  db: DatabaseSync
): GateInferenceCapabilities["ended"] {
  if (dismissed(db)) return []
  let buckets: OldRoutes["buckets"]
  try {
    buckets = oldRoutes.approved(db).buckets
  } catch {
    return []
  }
  return buckets.flatMap(({ name, kinds, provider, escalateTo = [] }) => {
    const to = [...new Set([provider, ...escalateTo].flatMap(partyOf))]
    return to.length === 0
      ? []
      : [{ name, to, mail: kinds.includes("digest.summarize") }]
  })
}
