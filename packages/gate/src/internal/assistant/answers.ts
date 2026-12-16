import {
  validateGateAssistantAskAnswer,
  validateGateAssistantWorkFailure,
} from "@eido/schemas"
import { isDeterministicSensitive } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { onlyKeys, requiredText } from "./args"
import type { Args } from "./args"
import { WorkUnavailable } from "./work"
import type { AssistantWork } from "./work"

// ask_local (#1338): the remote assistant asks a question, core's Ask answers it on the local
// model over the owner's mail, files and calendar, and only the answer text comes back through the
// work channel (work.ts). Before a remote client sees it, the gate applies ADR 0012's checks for
// anything that leaves the Mac: a size limit, the owner's sensitivity rules, and a refusal of an
// answer that quotes addresses or mail headers (raw mail). The rate limit is the tool's `perHour`,
// applied in mcp.ts. Core fences the question as untrusted material in every prompt.

export const QUESTION_MAX = 1000
/**
 * UTF-8 bytes of answer text the gate passes on. An answer to a question is a few sentences;
 * one longer than this is more likely copied material than an answer.
 */
export const ANSWER_MAX_BYTES = 4 * 1024
/** Questions per hour: each runs a local-model Ask and holds the foreground lane. */
export const ASK_LOCAL_PER_HOUR = 20
/** How long the gate waits for core's answer; under the relay's 60 s request timeout. */
export const ASK_TIMEOUT_MS = 50_000

const UNAVAILABLE = "eido cannot answer this right now"
/** An email address anywhere in the answer. */
const ADDRESS = /[^\s@<>()[\]"',;:]+@[a-z0-9-]+(\.[a-z0-9-]+)+/i
/** A raw mail or MIME header line. */
const MAIL_HEADER =
  /^[ \t>]*(from|to|cc|bcc|subject|date|reply-to|sender|message-id|in-reply-to|references|received|return-path|content-type|content-transfer-encoding|content-disposition|mime-version)[ \t]*:/im

export type AskLocalResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "refused" | "failed"; message: string }

/** Why the gate withholds an answer, or null to pass it on. */
export function withholdReason(
  answer: string,
  sensitivity: SensitivityConfig
): string | null {
  if (Buffer.byteLength(answer) > ANSWER_MAX_BYTES)
    return "eido withheld the answer: it is longer than eido sends to an assistant. Ask a narrower question."
  if (ADDRESS.test(answer) || MAIL_HEADER.test(answer))
    return "eido withheld the answer: it quotes mail addresses or headers, which stay on the Mac."
  if (isDeterministicSensitive(answer, sensitivity))
    return "eido withheld the answer: it touches material the owner keeps on the Mac."
  return null
}

export async function askLocal(
  args: Args,
  work: AssistantWork | undefined,
  sensitivity: SensitivityConfig
): Promise<AskLocalResult> {
  onlyKeys(args, ["question"])
  const question = requiredText(args, "question", {
    min: 1,
    max: QUESTION_MAX,
    pattern: /\S/,
    hint: "a question",
  })
  if (work === undefined) return { outcome: "failed", message: UNAVAILABLE }
  let body: unknown
  try {
    body = await work.ask(
      { kind: "ask", question },
      { timeoutMs: ASK_TIMEOUT_MS }
    )
  } catch (error) {
    if (error instanceof WorkUnavailable)
      return { outcome: "failed", message: UNAVAILABLE }
    throw error
  }
  if (validateGateAssistantWorkFailure(body).ok)
    return { outcome: "failed", message: "eido could not answer that" }
  const parsed = validateGateAssistantAskAnswer(body)
  if (!parsed.ok)
    return {
      outcome: "failed",
      message: "eido answered in an unexpected shape",
    }
  const { status, answer } = parsed.value
  if (status === "no_match")
    return { outcome: "ok", value: { status: "no_match" } }
  if (status === "refused")
    return {
      outcome: "failed",
      message: "eido could not answer that from what it has on the Mac",
    }
  const reason = withholdReason(answer, sensitivity)
  if (reason !== null) return { outcome: "refused", message: reason }
  return { outcome: "ok", value: { status: "answered", answer } }
}
