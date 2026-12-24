import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiAskRequest,
  validateCoreApiAskResponse,
  validateGateProposeResult,
  validateIntent,
} from "@eido/schemas"
import type { AskFigure, AskFollowUp, CoreApiAskResponse } from "@eido/schemas"
import type { DroppedCheck } from "@/lib/ask-dropped"
import { failureOf, readAskStream } from "@/lib/ask-stream"
import type { AskFailure } from "@/lib/ask-stream"
import { MAIN_THREAD_ID } from "@/lib/ask-threads"
import { isInjectionSuspected } from "@/lib/injection"

/** One finished exchange in the Ask transcript. */
export type AskTurn = { question: string; result: CoreApiAskResponse }

/** Why Ask or the request box got no answer when core said the model failed, and where to look. */
export const MODEL_DOWN_TEXT =
  "The local model is not responding. Check the Mac."

/** A change whose outcome core does not know: asking again could make it twice. */
export const UNCONFIRMED_TEXT =
  "This may have gone through. Look at Activity before you ask again."

/** The turn in flight, the one that failed, or the one whose connection dropped, after the finished turns. */
export type PendingAsk =
  | { status: "running"; question: string; text?: string }
  | {
      status: "error"
      question: string
      reason: "busy" | "unconfirmed" | "other"
    }
  | {
      status: "dropped"
      question: string
      askedAt: number
      check: DroppedCheck
    }

/** What the screen shows for the latest turn: nothing yet, one in flight, a failure, or its answer. */
export type AskState =
  | { status: "idle" }
  | PendingAsk
  | { status: "ready"; question: string; result: CoreApiAskResponse }

/**
 * Splits the transcript for the screen: the earlier turns, and the latest turn's state. A pending
 * turn is the latest; otherwise the last finished turn is.
 */
export function screenState(
  turns: readonly AskTurn[],
  pending: PendingAsk | undefined
): { history: readonly AskTurn[]; state: AskState } {
  if (pending !== undefined) return { history: turns, state: pending }
  const last = turns.at(-1)
  if (last === undefined) return { history: [], state: { status: "idle" } }
  return {
    history: turns.slice(0, -1),
    state: { status: "ready", ...last },
  }
}

/** A chat turn is a plain reply: it cites nothing, counts nothing and shows no coverage. */
export function isChatReply(result: CoreApiAskResponse): boolean {
  return result.route === "chat"
}

export type AskLoad =
  | { status: "ready"; value: CoreApiAskResponse }
  | { status: "error"; reason: AskFailure }

/**
 * Asks core a question. Core answers as an event stream when asked to: `onText` then hears the
 * provisional text as it is written, and the returned value is the checked answer, which
 * replaces whatever the stream showed. A plain JSON answer is read the same way without `onText`.
 * A question goes to the Main thread unless `conversationId` names another thread.
 */
export async function loadAnswer(
  question: string,
  signal: AbortSignal,
  onText?: (delta: string) => void,
  conversationId?: string
): Promise<AskLoad> {
  const request = validateCoreApiAskRequest({
    question: question.trim(),
    ...(conversationId === undefined || conversationId === MAIN_THREAD_ID
      ? {}
      : { conversationId }),
  })
  if (!request.ok) return { status: "error", reason: "other" }
  try {
    const response = await tracedFetch("/api/core/ask", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(onText === undefined ? {} : { accept: "text/event-stream" }),
      },
      cache: "no-store",
      body: JSON.stringify(request.value),
      signal,
    })
    if (response.status === 401)
      return { status: "error", reason: "unauthenticated" }
    if (!response.ok)
      return {
        status: "error",
        reason: failureOf(await response.json().catch(() => undefined)),
      }
    if (
      onText !== undefined &&
      response.body !== null &&
      response.headers.get("content-type")?.startsWith("text/event-stream")
    )
      return await readAskStream(response.body, onText)
    const checked = validateCoreApiAskResponse(await response.json())
    return checked.ok
      ? { status: "ready", value: checked.value }
      : { status: "error", reason: "other" }
  } catch (error) {
    // `json()` throws a SyntaxError for a body that arrived whole and is not JSON.
    return {
      status: "error",
      reason: error instanceof SyntaxError ? "other" : "network",
    }
  }
}

export type ProposalLoad =
  { status: "proposed"; href: "/queue" | "/activity" } | { status: "error" }

/** A selected candidate goes only to the core-to-gate proposal handoff, never an executor. */
export async function submitFollowUp(
  intent: unknown,
  signal: AbortSignal
): Promise<ProposalLoad> {
  const checked = validateIntent(intent)
  if (!checked.ok) return { status: "error" }
  try {
    const response = await tracedFetch("/api/core/intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ intent: checked.value, origin: "reactive" }),
      signal,
    })
    if (!response.ok) return { status: "error" }
    const result = validateGateProposeResult(await response.json())
    if (!result.ok || result.value.tier === "forbidden")
      return { status: "error" }
    return {
      status: "proposed",
      href: result.value.tier === "auto" ? "/activity" : "/queue",
    }
  } catch {
    return { status: "error" }
  }
}

export function answerParts(
  result: CoreApiAskResponse
): { text: string; tag?: string }[] {
  const known = new Set(result.citations.map((citation) => citation.tag))
  return result.answer
    .split(/(\[[A-Za-z]+\d+\])/g)
    .filter(Boolean)
    .map((text) => {
      const tag = text.slice(1, -1)
      return known.has(tag) && text.startsWith("[") ? { text, tag } : { text }
    })
}

/** Stable references identify computed values; prose and coincidental matching digits do not. */
export function computedFigures(result: CoreApiAskResponse): AskFigure[] {
  return result.figures.filter(
    (figure) =>
      figure.location === `/coverage/${figure.key}` &&
      figure.value === result.coverage[figure.key]
  )
}

export const FIGURE_LABELS: Record<AskFigure["key"], string> = {
  matched: "Matched",
  searched: "Searched",
  readInFull: "Read in full",
}

export function actionableFollowUps(result: CoreApiAskResponse): AskFollowUp[] {
  return result.status === "answered" ? result.followUps : []
}

/** The line over an answer's sources. */
export function sourceCountLabel(count: number): string {
  return `Used ${count.toLocaleString()} ${count === 1 ? "source" : "sources"}`
}

/** How many sources carry a warning: text that tried to pass as instructions, or phishing signals. */
export function flaggedSources(
  citations: readonly CoreApiAskResponse["citations"][number][],
  signalCounts: ReadonlyMap<string, number>
): number {
  return citations.filter(
    (citation) =>
      isInjectionSuspected({
        injectionSuspected: citation.injectionSuspected,
        reasons: citation.injectionReasons,
      }) || signalCounts.has(citation.documentId)
  ).length
}
