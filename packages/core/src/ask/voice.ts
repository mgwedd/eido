import type { CoreApiVoiceTurnResponse, InferenceTaskKind } from "@eido/schemas"
import type { InferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"
import { ask } from "./ask"
import type { AskDeps, AskResult, AskRole } from "./types"

// One voice turn (ADR 0016): a question transcribed on the phone, answered by the Ask pipeline
// and shaped to be spoken. A voice turn runs no write: a write the owner asks for comes back as a
// settings proposal, which the phone signs with its passkey or Face ID step like any other card.

/**
 * The task kind every model call of a voice turn carries. It is not on the gate's remote-eligible
 * list (ADR 0012), so no bucket the owner signs can send a voice turn off the Mac.
 */
export const VOICE_TURN_KIND = "voice.turn" satisfies InferenceTaskKind

/** The longest spoken answer, in characters: a few sentences. */
export const SPOKEN_LIMIT = 600

/** What is spoken when the pipeline refuses and gives no answer. */
export const REFUSED_SPOKEN = "I can't answer that right now."

/** What is spoken when an answer is empty once its citation tags are gone. */
export const EMPTY_SPOKEN = "I have no answer to that."

export interface VoiceTurnCaller {
  role: AskRole
  /** Read tools only and no proposals, whatever the role. */
  readOnly: boolean
}

/** The ask deps a voice turn uses. It keeps no conversation, so a turn stands alone. */
export type VoiceTurnDeps = Omit<
  AskDeps,
  | "conversation"
  | "allocateSourceTag"
  | "followUpReserveTokens"
  | "onFound"
  | "onText"
>

/** `client` with every request's kind replaced by `VOICE_TURN_KIND`. */
function voiceClient(client: ModelClient): ModelClient {
  return {
    complete: (request, options) =>
      client.complete({ ...request, kind: VOICE_TURN_KIND }, options),
  }
}

/**
 * `queue` whose jobs see a client that labels every request `VOICE_TURN_KIND`, so the router
 * keeps each call of the turn local whatever step of the pipeline makes it.
 */
export function voiceQueue(queue: InferenceQueue): InferenceQueue {
  return {
    run: (lane, job, options) =>
      queue.run(lane, (client) => job(voiceClient(client)), options),
    runBatched: (items, plan, job, options) =>
      queue.runBatched(
        items,
        plan,
        (batch, client) => job(batch, voiceClient(client)),
        options
      ),
    get pending() {
      return queue.pending
    },
  }
}

/** The role the turn runs under: the owner only when the caller is the owner and asked for writes. */
export function voiceRole(caller: VoiceTurnCaller): AskRole {
  return caller.role === "owner" && !caller.readOnly ? "owner" : "assistant"
}

/** `text` cut to `SPOKEN_LIMIT`, at the last sentence end that fits when there is one. */
function capped(text: string): string {
  if (text.length <= SPOKEN_LIMIT) return text
  const head = text.slice(0, SPOKEN_LIMIT)
  const end = Math.max(
    head.lastIndexOf(". "),
    head.lastIndexOf("? "),
    head.lastIndexOf("! ")
  )
  if (end > 0) return head.slice(0, end + 1)
  return `${head.slice(0, SPOKEN_LIMIT - 1).trimEnd()}…`
}

/** The answer as speech: citation tags removed, whitespace collapsed, the length capped. */
export function spokenText(answer: string): string {
  const plain = answer
    .replace(/ ?\[M\d+\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
  return plain === "" ? "" : capped(plain)
}

/** The voice response for one pipeline result. Proposals reach only an owner turn. */
export function voiceTurnResponse(
  result: AskResult,
  role: AskRole
): CoreApiVoiceTurnResponse {
  const spoken = spokenText(result.answer)
  const proposals = role === "owner" ? (result.proposals ?? []) : []
  return {
    status: result.status,
    spoken:
      spoken !== ""
        ? spoken
        : result.status === "refused"
          ? REFUSED_SPOKEN
          : EMPTY_SPOKEN,
    ...(proposals.length === 0 ? {} : { proposals: [...proposals] }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  }
}

/**
 * Answers one transcribed question through the Ask pipeline on a local-only queue. A caller that
 * is not the owner, or asks read-only, gets the read settings tools and no proposals; the
 * settings toolkit still offers only reads once a fenced result is in the prompt.
 */
export async function voiceTurn(
  transcript: string,
  caller: VoiceTurnCaller,
  deps: VoiceTurnDeps
): Promise<CoreApiVoiceTurnResponse> {
  const role = voiceRole(caller)
  const result = await ask(transcript, {
    ...deps,
    queue: voiceQueue(deps.queue),
    ...(deps.settings === undefined
      ? {}
      : { settings: { ...deps.settings, role } }),
  })
  return voiceTurnResponse(result, role)
}
