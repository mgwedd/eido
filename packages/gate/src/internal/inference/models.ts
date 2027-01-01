import type { DatabaseSync } from "node:sqlite"
import {
  INFERENCE_VENDOR_HOSTS,
  validateGateInferenceModelSet,
  validateGateInferenceModelsRequest,
  validateInferenceVendor,
} from "@eido/schemas"
import type {
  GateInferenceCapabilities,
  GateInferenceModels,
  GateInferenceModelSet,
  InferenceVendor,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import type { Seen } from "../health/seen"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { passVendors } from "../pass/vendor-keys"
import { jsonBody } from "../phone/shared"
import { atomically } from "../transaction"
import type { Vault } from "../vault/vault"
import { allowAttempt } from "../rate-limit"
import type { RateState, RateWindow } from "../rate-limit"
import { dismissEndedRoutes, endedRoutes } from "./ended"
import { failureReply, refusalReply } from "./replies"
import { bodyOf, exchange } from "./vendor-call"
import { vendorKeyEntry } from "./vendor-key"
import { modelsRequest, parseModels } from "./vendors"

// Which of a provider's models the gate asks (ADR 0012). The choice opens nothing: the rules say
// which provider reads what, and it is the same one whatever model it runs. So it takes a session
// and no passkey, and it is no part of the signed rules. It has to be a name that the provider lists
// for the owner's key right then, so nobody with a session alone can point eido at anything else, and
// never one that searches the web, which could turn the owner's words into a query somewhere else.

/** The vendors the gate can call: the keys of the one host list, so they cannot drift from it. */
const VENDORS: readonly InferenceVendor[] = Object.keys(
  INFERENCE_VENDOR_HOSTS
).flatMap((name) => {
  const vendor = validateInferenceVendor(name)
  return vendor.ok ? [vendor.value] : []
})

const LIST_TIMEOUT_MS = 15_000
const MOST_MODELS = 500
/** Each list sends the owner's key and may start their password manager's command. */
export const LISTS_PER_HOUR = 60
const HOUR_MS = 60 * 60 * 1000
const lists = new WeakMap<DatabaseSync, RateState>()

/** Counts one list against the hour, for every provider together. */
function mayList(db: DatabaseSync): boolean {
  const state = lists.get(db) ?? new Map<string, RateWindow>()
  lists.set(db, state)
  return allowAttempt(state, "lists", Date.now(), LISTS_PER_HOUR, HOUR_MS)
}

/** Providers call these "search" or "deep-research", and both hold the word. */
const searchesTheWeb = (model: string): boolean => /search/i.test(model)

/** The model the owner chose for a vendor, or undefined when they chose none that may be asked. */
export function outsideModel(
  db: DatabaseSync,
  vendor: InferenceVendor
): string | undefined {
  const stored = validateGateInferenceModelSet({
    vendor,
    model: db
      .prepare("SELECT model FROM outside_models WHERE vendor = ?")
      .get(vendor)?.["model"],
  })
  return stored.ok && !searchesTheWeb(stored.value.model)
    ? stored.value.model
    : undefined
}

type ModelState = {
  db: DatabaseSync
  vault?: Vault
  /** Finds a vendor's key for one call. */
  vendorKey?: (vendor: InferenceVendor) => Promise<string | undefined>
  /** What the doctor remembers of the last calls. */
  seen?: Pick<Seen, "vendors">
}

/**
 * `GET /inference/capabilities` (phone listener with a session, and the data listener for core).
 * `key` says only whether a vendor has one. A key in the vault is read to answer that and is never
 * put in the reply. A vault that cannot be read (locked keychain) is 503, not "no key".
 */
export async function getInferenceCapabilities({
  db,
  vault,
}: ModelState): Promise<Reply> {
  try {
    // A vendor read from Proton Pass has a key when the owner signed where it is (ADR 0021).
    const fromPass = passVendors(db)
    const body: GateInferenceCapabilities = {
      providers: await Promise.all(
        VENDORS.map(async (vendor) => {
          const model = outsideModel(db, vendor)
          return {
            vendor,
            key:
              fromPass.has(vendor) ||
              (vault !== undefined &&
                (await vault.get(vendorKeyEntry(vendor))) !== undefined),
            ...(model === undefined ? {} : { model }),
          }
        })
      ),
      ended: endedRoutes(db),
    }
    return { status: 200, body }
  } catch {
    return apiError(503, "unavailable", "the vendor keys cannot be checked")
  }
}

/** `POST /inference/ended/dismiss`: the owner has seen which of their old routes ended. */
export function dismissInferenceEnded(state: ModelState): Promise<Reply> {
  dismissEndedRoutes(state.db)
  return getInferenceCapabilities(state)
}

/** Every model a vendor lists for the owner's key that eido may ask. Only the key is sent. */
async function modelsOf(
  vendor: InferenceVendor,
  { db, vendorKey }: ModelState,
  fetchVendor: typeof fetch
): Promise<{ ok: true; models: string[] } | { ok: false; reply: Reply }> {
  if (!mayList(db)) return { ok: false, reply: refusalReply("rate_limited") }
  let key: string | undefined
  try {
    key = await vendorKey?.(vendor)
  } catch {
    key = undefined
  }
  if (key === undefined)
    return {
      ok: false,
      reply: apiError(
        409,
        "unavailable",
        "the gate holds no key for this provider"
      ),
    }
  append(db, {
    actor: "owner",
    action: "inference.models.listed",
    target: vendor,
    detailHash: payloadHash({ vendor }),
  })
  const asked = modelsRequest(vendor, key)
  const read = bodyOf(
    await exchange(
      fetchVendor,
      asked,
      { method: "GET", headers: asked.headers },
      AbortSignal.timeout(LIST_TIMEOUT_MS)
    )
  )
  if (!read.ok) return { ok: false, reply: failureReply(read.reason) }
  const found = parseModels(vendor, read.body)
  return found === undefined
    ? { ok: false, reply: failureReply("invalid_reply") }
    : {
        ok: true,
        models: found.filter(
          (model) =>
            !searchesTheWeb(model) &&
            validateGateInferenceModelSet({ vendor, model }).ok
        ),
      }
}

/** `POST /inference/model`: which of a vendor's models the gate asks from now on. */
export async function setInferenceModel(
  request: GateRequest,
  state: ModelState,
  fetchVendor: typeof fetch = fetch
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateInferenceModelSet(parsed.value)
  if (!checked.ok)
    return apiError(400, "invalid_request", "name a vendor and its model")
  const body: GateInferenceModelSet = checked.value
  const { db } = state
  if (searchesTheWeb(body.model))
    return apiError(
      400,
      "invalid_request",
      "this model searches the web, which could send your words to other places, so eido does not use it"
    )
  const listed = await modelsOf(body.vendor, state, fetchVendor)
  if (!listed.ok) return listed.reply
  if (!listed.models.includes(body.model))
    return apiError(
      400,
      "invalid_request",
      "the provider lists no model with this name for your key"
    )
  atomically(db, () => {
    db.prepare(
      `INSERT INTO outside_models (vendor, model) VALUES (?, ?)
       ON CONFLICT (vendor) DO UPDATE SET model = excluded.model`
    ).run(body.vendor, body.model)
    append(db, {
      actor: "owner",
      action: "inference.model.set",
      target: body.vendor,
      detailHash: payloadHash(body),
    })
  })
  // How the model before it answered says nothing of this one.
  state.seen?.vendors.delete(body.vendor)
  return { status: 200, body }
}

/** `POST /inference/models`: what a vendor lists for the owner's key. */
export async function listInferenceModels(
  request: GateRequest,
  state: ModelState,
  fetchVendor: typeof fetch = fetch
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateInferenceModelsRequest(parsed.value)
  if (!checked.ok) return apiError(400, "invalid_request", "name a vendor")
  const { vendor } = checked.value
  const listed = await modelsOf(vendor, state, fetchVendor)
  if (!listed.ok) return listed.reply
  const body: GateInferenceModels = {
    vendor,
    models: listed.models.slice(0, MOST_MODELS),
  }
  return { status: 200, body }
}
