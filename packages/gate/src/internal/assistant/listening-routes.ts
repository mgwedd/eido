import type { DatabaseSync } from "node:sqlite"
import { validateGateAssistantListeningStop } from "@eido/schemas"
import type { GateAssistantListening } from "@eido/schemas"
import { ControlStateError } from "../control-checkpoint"
import { stepRules } from "../decisions/step-rules"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { NarrowingUnverified } from "../narrowing"
import { invalid, jsonBody } from "../phone/shared"
import type { Clock } from "../sessions"
import { lastReplyRead } from "./email-replies"
import {
  givenAnyway,
  givenOf,
  listenings,
  listeningVerified,
  stopAllListening,
  stopListening,
} from "./listening"

// The phone listener's side of hearing replies (ADR 0026): what is heard, and stopping any of it.
// Both need the session alone. Only an approved email starts one.

type State = { db: DatabaseSync }

/** The schema's `maxItems`. */
const LISTED = 500

function listeningView(db: DatabaseSync, now: number): GateAssistantListening {
  const rules = stepRules(db)
  return {
    verified: listeningVerified(db),
    conversations: listenings(db, now)
      .slice(0, LISTED)
      .map((one) => {
        const { see, hide } = givenOf(rules, one)
        return {
          id: one.id,
          party: one.party,
          to: [...one.people],
          subject: one.subject,
          see,
          hide: [...hide],
          byRules: givenAnyway(rules, one),
          since: one.since,
          until: one.until,
          lastReadAt: lastReplyRead(db, one.id),
        }
      }),
  }
}

/** `GET /assistant/listening` */
export const getListening = ({ db }: State, now: Clock): Reply => ({
  status: 200,
  body: listeningView(db, now().getTime()),
})

/** `POST /assistant/listening/stop`: ends one, or all of them, and answers with what is left. */
export async function stopListeningRoute(
  request: GateRequest,
  { db }: State,
  now: Clock
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateAssistantListeningStop(parsed.value)
  if (!checked.ok) return invalid("what to stop", checked.errors)
  const { id } = checked.value
  // Nothing can be told of one conversation then, so it is not said to be stopped. Stopping all of
  // them starts over from here.
  if (id !== undefined && !listeningVerified(db))
    return apiError(503, "unavailable", "what is heard cannot be verified")
  try {
    if (id === undefined) stopAllListening(db)
    // One that ended by itself, or that another tap stopped, is stopped: there is nothing to say.
    else stopListening(db, id, now().getTime())
  } catch (error) {
    if (
      error instanceof ControlStateError ||
      error instanceof NarrowingUnverified
    )
      return apiError(503, "unavailable", "this cannot be stored right now")
    throw error
  }
  return getListening({ db }, now)
}
