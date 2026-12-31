import type { CoreApiVoiceTurnResponse } from "@eido/schemas"
import { asksToRemember } from "../memory/capture"
import { ask } from "./ask"
import { asksToForget } from "./memories"
import type { AskDeps, AskResult, AskRole } from "./types"

// One voice turn (ADR 0016): a question transcribed on the phone, answered by the Ask pipeline
// and shaped to be spoken. A voice turn runs no write: a write the owner asks for comes back as a
// settings proposal, which the phone signs with its passkey or Face ID step like any other card.

/** The longest spoken answer, in characters: a few sentences. */
export const SPOKEN_LIMIT = 600

/** What is spoken when the pipeline refuses and gives no answer. */
export const REFUSED_SPOKEN = "I can't answer that right now."

/** What is spoken when an answer is empty once its citation tags are gone. */
export const EMPTY_SPOKEN = "I have no answer to that."

// Speech is easily misheard, and a voice turn writes nothing (ADR 0016), so no memory is ever
// saved or deleted by voice.

/** What is spoken when the owner asks for something to be remembered. */
export const REMEMBER_SPOKEN =
  "I can’t save that by voice. Tell me in the chat and I’ll remember it."

/** What is spoken when the owner asks for something to be forgotten. */
export const FORGET_SPOKEN =
  "I can’t delete a memory by voice. You can do that in Memories, in the chat."

export interface VoiceTurnCaller {
  role: AskRole
  /** Read tools only and no proposals, whatever the role. */
  readOnly: boolean
}

/**
 * The ask deps a voice turn uses. It keeps no conversation, so a turn stands alone. It is answered
 * on the Mac whatever the access rules open: speech has no place to say that another AI read it.
 */
export type VoiceTurnDeps = Omit<
  AskDeps,
  | "conversation"
  | "allocateSourceTag"
  | "followUpReserveTokens"
  | "onFound"
  | "onText"
  | "outside"
>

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
 * Answers one transcribed question through the Ask pipeline. A caller that
 * is not the owner, or asks read-only, gets the read settings tools and no proposals; the
 * settings toolkit still offers only reads once a fenced result is in the prompt. The owner's
 * memories shape the answer; a request to save or delete one is only answered.
 */
export async function voiceTurn(
  transcript: string,
  caller: VoiceTurnCaller,
  deps: VoiceTurnDeps
): Promise<CoreApiVoiceTurnResponse> {
  const role = voiceRole(caller)
  // The type leaves it out, and a wider object would still bring it along.
  const own: AskDeps = { ...deps }
  delete own.outside
  // Only the owner's own memories exist, whoever holds the phone.
  const memory = caller.role === "owner" ? deps.memory : undefined
  if (memory !== undefined) {
    const spoken = asksToForget(transcript, memory.known())
      ? FORGET_SPOKEN
      : asksToRemember(transcript)
        ? REMEMBER_SPOKEN
        : undefined
    if (spoken !== undefined) return { status: "answered", spoken }
  }
  const result = await ask(transcript, {
    ...own,
    memory:
      memory === undefined
        ? undefined
        : { known: memory.known, onUsed: memory.onUsed, spoken: true },
    ...(deps.settings === undefined
      ? {}
      : { settings: { ...deps.settings, role } }),
  })
  return voiceTurnResponse(result, role)
}
