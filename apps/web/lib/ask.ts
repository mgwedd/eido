import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiAskRequest,
  validateCoreApiAskResponse,
  validateGateProposeResult,
  validateIntent,
} from "@eido/schemas"
import type {
  AskFigure,
  AskFollowUp,
  CoreApiAskResponse,
  CoreApiAskStopRequest,
} from "@eido/schemas"
import type { DroppedCheck } from "@/lib/ask-dropped"
import { failureOf, readAskStream } from "@/lib/ask-stream"
import type { AskFailure, AskHearing, FoundItem } from "@/lib/ask-stream"
import { MAIN_THREAD_ID } from "@/lib/ask-threads"
import { isInjectionSuspected } from "@/lib/injection"

/** Why a question or a request got no answer when core said the model failed, and where to look. */
export const MODEL_DOWN_TEXT =
  "The local model is not responding. Check the Mac."

/** A turn in flight, one that failed, or one whose connection dropped. */
export type PendingAsk = {
  question: string
  /** The owner typed all of it, which still holds when it is asked again. */
  typed?: boolean
} & (
  | {
      status: "running"
      text?: string
      /** What the search found, shown before the words. */
      found?: readonly FoundItem[]
    }
  | { status: "error"; reason: "busy" | "other" }
  | { status: "dropped"; askedAt: number; check: DroppedCheck }
)

/** Where a question stands: nothing asked yet, one in flight, a failure, or its answer. */
export type AskState =
  | { status: "idle" }
  | PendingAsk
  | { status: "ready"; question: string; result: CoreApiAskResponse }

/** A chat turn is a plain reply: it cites nothing, counts nothing and shows no coverage. */
export function isChatReply(result: CoreApiAskResponse): boolean {
  return result.route === "chat"
}

export type AskLoad =
  | { status: "ready"; value: CoreApiAskResponse }
  | { status: "error"; reason: AskFailure }

/**
 * Asks core a question. Core answers as an event stream when asked to: `hearing` then gets what
 * was found and the provisional text as it is written, and the returned value is the checked
 * answer, which replaces whatever the stream showed. A plain JSON answer is read without it.
 * A question goes to the Main thread unless `conversationId` names another thread. `askId`, a
 * random UUID, is the name `stopAnswer` stops it by. `typed` says that the owner typed the whole
 * question into the box.
 */
export async function loadAnswer(
  question: string,
  signal: AbortSignal,
  hearing?: AskHearing,
  conversationId?: string,
  askId?: string,
  typed = false
): Promise<AskLoad> {
  const request = validateCoreApiAskRequest({
    question: question.trim(),
    ...(conversationId === undefined || conversationId === MAIN_THREAD_ID
      ? {}
      : { conversationId }),
    ...(askId === undefined ? {} : { askId }),
    ...(typed ? { typed } : {}),
  })
  if (!request.ok) return { status: "error", reason: "other" }
  try {
    const response = await tracedFetch("/api/core/ask", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(hearing === undefined ? {} : { accept: "text/event-stream" }),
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
      hearing !== undefined &&
      response.body !== null &&
      response.headers.get("content-type")?.startsWith("text/event-stream")
    )
      return await readAskStream(response.body, hearing)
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

/**
 * Stops a question in core, which goes on with one whose connection only closed. Nothing depends
 * on the reply: a stop that never arrives lets the question end by itself.
 */
export async function stopAnswer(askId: string): Promise<void> {
  await tracedFetch("/api/core/ask/stop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    cache: "no-store",
    body: JSON.stringify({ askId } satisfies CoreApiAskStopRequest),
  }).catch(() => undefined)
}

export type ProposalLoad =
  { status: "proposed"; opens: "waiting" | "done" } | { status: "error" }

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
      opens: result.value.tier === "auto" ? "done" : "waiting",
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

/**
 * What core added after its own sentence, where the chat shows words of its own in that sentence's
 * place: what it kept from the message, or did not keep.
 */
export function addedNote(result: CoreApiAskResponse): string {
  const [text, end] =
    result.status === "refused"
      ? [result.reason ?? "", ". "]
      : [result.answer, "\n\n"]
  const at = text.indexOf(end)
  return at === -1 ? "" : text.slice(at + end.length)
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
