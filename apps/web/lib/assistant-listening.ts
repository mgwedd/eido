import {
  repliesSentence,
  validateGateAssistantListening,
  type GateAssistantListening,
} from "@eido/schemas"
import { partyName } from "@/lib/activity-runs"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import { formatDate, formatDateTime } from "@/lib/connectors"

// The emails whose replies an assistant hears now, and stopping any of them (ADR 0026). Stopping
// only takes access away, so it is one tap. The answers hold addresses and subjects, so they never
// reach the service worker's cache (public/sw-routing.js).

const LISTENING_PATH = "/assistant/listening"

export type Conversation = GateAssistantListening["conversations"][number]

/** `absent`: the gate is from before there was such a list. */
export type ListeningLoad =
  | { status: "ready"; view: GateAssistantListening }
  | { status: "absent" | "expired" | "unreachable" | "error" }

function loadOf(outcome: GateOutcome<GateAssistantListening>): ListeningLoad {
  switch (outcome.kind) {
    case "ok":
      return { status: "ready", view: outcome.value }
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "unreachable":
      return { status: "unreachable" }
    case "refused":
      return { status: outcome.status === 404 ? "absent" : "error" }
    case "invalid":
      return { status: "error" }
  }
}

export const loadListening = async (
  signal?: AbortSignal
): Promise<ListeningLoad> =>
  loadOf(
    await callGate(
      LISTENING_PATH,
      validateGateAssistantListening,
      signal === undefined ? {} : { signal }
    )
  )

/** Stops one, or all of them, one on its way included. It answers with what is still heard. */
export const stopListening = async (id?: string): Promise<ListeningLoad> =>
  loadOf(
    await callGate(`${LISTENING_PATH}/stop`, validateGateAssistantListening, {
      method: "POST",
      body: id === undefined ? {} : { id },
    })
  )

export const subjectOf = ({ subject }: Conversation): string =>
  subject.trim() === "" ? "No subject" : subject

/** "Claude gets a short summary of the replies, until Jan 23, 2027, with amounts hidden." */
export const heardWords = (one: Conversation): string =>
  repliesSentence(one.party, one, `until ${formatDate(one.until)}`)

export const lastReadWords = ({ party, lastReadAt }: Conversation): string =>
  lastReadAt === null
    ? `${partyName(party)} hasn’t read a reply yet.`
    : `${partyName(party)} last read replies on ${formatDateTime(lastReadAt)}.`

/** Said where stopping this one does not keep the mail of its people from the party. */
export const anywayWords = ({ party }: Conversation): string =>
  `Your rules let ${partyName(party)} read mail from them anyway.`

export const LISTENING_WORDS = {
  loading: "Loading what is heard…",
  unreachable:
    "Eido on your Mac did not answer. Check that Tailscale is connected.",
  error: "What is heard could not be read.",
  none: "No replies are heard now.",
  unverified:
    "Eido can’t verify what you stopped, or your rules. Until it can, no replies are heard.",
  after:
    "Giving Claude less of your email stops all of these. What it read already can’t be taken back.",
  stopped: "Stopped. New replies in that conversation are not heard.",
  stoppedAll: "Stopped. No replies are heard now.",
  notStopped: "Not stopped. Try again.",
  noAnswer: "No answer from your Mac, so this may still be heard. Try again.",
} as const
