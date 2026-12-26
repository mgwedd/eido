import {
  ACCESS_AREAS,
  ACCESS_PARTIES,
  validateInferenceVendor,
  widest,
} from "@eido/schemas"
import type {
  GateOutsideReaders,
  InferenceBucket,
  InferenceVendor,
} from "@eido/schemas"
import { givenOf, listenings } from "../assistant/listening"
import { REMOTE_ASSISTANT } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
import { apiError } from "../http"
import type { Reply } from "../http"
import {
  approvedInferenceRoutes,
  isProtonMailBucket,
} from "../inference/assignments"
import { vendorsWithKey } from "../inference/routes"
import type { PhoneState } from "../phone/types"
import { accessState } from "./layers"

type Reader = GateOutsideReaders["readers"][number]

const VENDOR_NAMES: Readonly<Record<InferenceVendor, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  lumo: "Proton Lumo",
}

const vendorsOf = (bucket: InferenceBucket): InferenceVendor[] =>
  [bucket.provider, ...(bucket.escalateTo ?? [])].flatMap((step) =>
    typeof step === "string" ? [] : [step.vendor]
  )

/**
 * The assistant that comes to eido by itself, where its link is set up and the rules, or an email
 * the owner signed with its replies, open something.
 */
function assistant(state: PhoneState, now: number): Reader[] {
  if ((state.assistantSurfaces ?? []).length === 0) return []
  const { layers } = accessState(state.db)
  const rules = stepRules(state.db)
  const heard = listenings(state.db, now)
    .filter(({ party }) => party === REMOTE_ASSISTANT)
    .map((listening) => givenOf(rules, listening).see)
  const reads = ACCESS_AREAS.flatMap((area) => {
    const see = Math.max(
      widest(layers, area, REMOTE_ASSISTANT).see,
      ...(area === "email" ? heard : [])
    )
    return see === 0 ? [] : [{ area, see }]
  })
  const name = ACCESS_PARTIES.find(({ id }) => id === REMOTE_ASSISTANT)?.name
  return reads.length === 0 || name === undefined
    ? []
    : [{ party: REMOTE_ASSISTANT, name, asked: false, reads }]
}

/**
 * The model vendors of the owner's signed list (ADR 0012), of those that have a key. One gets the
 * question alone, which is what `asked` says; the one for Proton mail gets whole passages of it,
 * with the private details replaced.
 */
async function vendors(state: PhoneState): Promise<Reader[]> {
  const { buckets } = approvedInferenceRoutes(state.db)
  const mail = new Set(buckets.filter(isProtonMailBucket).flatMap(vendorsOf))
  const asked = new Set(
    buckets.filter((bucket) => !isProtonMailBucket(bucket)).flatMap(vendorsOf)
  )
  if (mail.size + asked.size === 0) return []
  const keyed = await vendorsWithKey(state)
  return Object.entries(VENDOR_NAMES).flatMap(([id, name]) => {
    const vendor = validateInferenceVendor(id)
    if (!vendor.ok || !keyed.has(vendor.value)) return []
    const summarizes = mail.has(vendor.value)
    return summarizes || asked.has(vendor.value)
      ? [
          {
            party: id,
            name,
            asked: asked.has(vendor.value),
            reads: summarizes ? [{ area: "email" as const, see: 100 }] : [],
          },
        ]
      : []
  })
}

/**
 * `GET /access/outside`: which AIs outside eido get something now. What cannot be verified or
 * checked is a 503, never "none".
 */
export async function getOutsideReaders(
  state: PhoneState,
  now: Date
): Promise<Reply> {
  try {
    const body: GateOutsideReaders = {
      readers: [...(await vendors(state)), ...assistant(state, now.getTime())],
    }
    return { status: 200, body }
  } catch {
    return apiError(
      503,
      "unavailable",
      "the AIs outside eido cannot be checked"
    )
  }
}
