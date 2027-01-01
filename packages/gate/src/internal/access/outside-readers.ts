import {
  ACCESS_AREAS,
  ACCESS_PARTIES,
  LEAST_TO_ASK,
  MODEL_PARTIES,
  validateGateInferenceCapabilities,
  widest,
} from "@eido/schemas"
import type { GateOutsideReaders } from "@eido/schemas"
import { givenOf, listenings } from "../assistant/listening"
import { REMOTE_ASSISTANT } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
import { apiError } from "../http"
import type { Reply } from "../http"
import { getInferenceCapabilities } from "../inference/models"
import type { PhoneState } from "../phone/types"
import { accessState } from "./layers"

type Reader = GateOutsideReaders["readers"][number]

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
 * The vendors that can be called: each has a key and a chosen model. A vault that cannot be read
 * throws, since that is not the same as holding no key.
 */
async function callable(state: PhoneState): Promise<ReadonlySet<string>> {
  const reply = await getInferenceCapabilities(state)
  const body = validateGateInferenceCapabilities(reply.body)
  if (reply.status !== 200 || !body.ok) throw new Error("keys not readable")
  return new Set(
    body.value.providers.flatMap(({ vendor, key, model }) =>
      key && model !== undefined ? [vendor] : []
    )
  )
}

/**
 * The AI models eido can ask (`MODEL_PARTIES`, the one list), where the owner's rules open
 * something to them. A model is sent the question typed with what they open, so `asked` is true of
 * each. Apple's needs no key: whether Eido Helper is set up to reach it is core's to say
 * (`GET /ask/readers`).
 */
async function models(state: PhoneState): Promise<Reader[]> {
  const { layers } = accessState(state.db)
  const open = MODEL_PARTIES.flatMap(({ id, name }) => {
    const reads = ACCESS_AREAS.flatMap((area) => {
      const { see } = widest(layers, area, id)
      return see < LEAST_TO_ASK ? [] : [{ area, see }]
    })
    return reads.length === 0 ? [] : [{ party: id, name, asked: true, reads }]
  })
  if (open.every(({ party }) => party === "apple")) return open
  const ready = await callable(state)
  return open.filter(({ party }) => party === "apple" || ready.has(party))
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
      readers: [...(await models(state)), ...assistant(state, now.getTime())],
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
