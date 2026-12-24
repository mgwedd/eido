import { validateCoreApiVoiceTurnRequest } from "@eido/schemas"
import type { CoreApiVoiceTurnResponse, Logger } from "@eido/schemas"
import type { AskRole } from "../ask/types"
import type { VoiceTurnCaller } from "../ask/voice"

export const VOICE_TURN_PATH = "/voice/turn"

/** One voice turn (`voiceTurn` bound to its index, queue and settings toolkit). */
export type VoiceTurner = (
  transcript: string,
  caller: VoiceTurnCaller,
  signal: AbortSignal
) => Promise<CoreApiVoiceTurnResponse>

export type VoiceTurnRouteResult =
  | { ok: true; body: CoreApiVoiceTurnResponse }
  | { ok: false; code: "invalid"; issues: readonly string[] }
  | { ok: false; code: "busy" }
  | { ok: false; code: "stopped" }

/**
 * Validates the body and runs the turn. The log line names the route and the outcome only: the
 * transcript, the answer and any error text never reach it (the logger adds the request id).
 * `signal` aborts when the caller goes away: a voice turn keeps no conversation, so nobody would
 * ever hear the answer.
 */
export async function voiceTurnRoute(
  turn: VoiceTurner,
  raw: unknown,
  role: AskRole,
  log: Logger,
  signal: AbortSignal
): Promise<VoiceTurnRouteResult> {
  const validation = validateCoreApiVoiceTurnRequest(raw)
  if (!validation.ok) {
    log("voice.turn", { route: VOICE_TURN_PATH, outcome: "invalid" })
    return { ok: false, code: "invalid", issues: validation.errors }
  }
  const { transcript, readOnly } = validation.value
  let body: CoreApiVoiceTurnResponse
  try {
    body = await turn(
      transcript.trim(),
      { role, readOnly: readOnly === true },
      signal
    )
  } catch {
    if (signal.aborted) {
      log("voice.turn", { route: VOICE_TURN_PATH, outcome: "stopped" })
      return { ok: false, code: "stopped" }
    }
    log("voice.turn", { route: VOICE_TURN_PATH, outcome: "failed" }, "warn")
    return { ok: false, code: "busy" }
  }
  log("voice.turn", { route: VOICE_TURN_PATH, outcome: body.status })
  return { ok: true, body }
}
