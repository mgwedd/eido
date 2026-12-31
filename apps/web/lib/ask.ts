import { tracedFetch } from "@/lib/traced-fetch"
import {
  ACCESS_PARTIES,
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
import { listed } from "@/lib/listed"
import { isThingKind, thingOf, type ThingKind } from "@/lib/things"

/** Why a question or a request got no answer when core said the model failed, and where to look. */
export const MODEL_DOWN_TEXT = "The AI model is not answering. Check the Mac."

/** A change whose outcome core does not know: asking again could make it twice. */
export const UNCONFIRMED_TEXT =
  "This may have gone through. Look at What eido did before you ask again."

/** A turn in flight, one that was stopped or failed, or one whose connection dropped. */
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
  /** The owner stopped it after some of its answer was on screen. */
  | { status: "stopped"; text: string; found?: readonly FoundItem[] }
  | { status: "error"; reason: "busy" | "unconfirmed" | "other" }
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
 * random UUID, is the name `stopAnswer` stops it by, and the same one again gets the first answer.
 * `typed` says that the owner typed the whole question into the box.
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

/** Who an answer came from: the AI outside eido that wrote it, and those sent items in vain. */
export type AnswerReaders = Pick<CoreApiAskResponse, "readBy" | "alsoAsked">

const readerName = (party: string): string =>
  ACCESS_PARTIES.find(({ id }) => id === party)?.name ?? party

const itemCount = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? "item" : "items"}`

/**
 * Where the owner's items were read for an answer, the same when it is written and when it is read
 * back: "Anthropic read 3 items for this answer. Proton Lumo was sent 2 too." `cites`: it names
 * items of the owner's. `answered`: it says something, so someone wrote it. Undefined when nothing
 * was sent and nothing of the owner's is in it.
 */
export function readersWords(
  { readBy, alsoAsked = [] }: AnswerReaders,
  { cites, answered }: { cites: boolean; answered: boolean }
): string | undefined {
  const sent = (count: (items: number) => string) =>
    listed(
      alsoAsked.map(({ party, items }, index) =>
        index === 0
          ? `${readerName(party)} was sent ${count(items)}`
          : `${readerName(party)} ${items.toLocaleString()}`
      )
    )
  if (readBy !== undefined)
    return `${readerName(readBy.party)} read ${itemCount(readBy.items)} for this answer.${
      alsoAsked.length === 0
        ? ""
        : ` ${sent((items) => items.toLocaleString())} too.`
    }`
  if (alsoAsked.length > 0)
    return `${sent(itemCount)}.${answered ? " Your Mac wrote this answer." : ""}`
  return cites ? "Written on your Mac" : undefined
}

// The two sentences core writes about a setting that Ask cannot change (`unsupportedAnswer` and
// `secretAnswer` in core's ask/settings.ts), whole: what is before the address, and what is after.
const POINTER =
  /^((?:I can't [a-z ]+ here\. Do it|Secrets never pass through the assistant\. Set it) at ([^()]+) \()\/\?open=([a-z-]+)(\)(?:\.|, where you approve the change with your passkey\.))$/i

/**
 * The card that an answer sends the owner to, with the words around its address. Only eido's own
 * sentence has one: the whole answer is that sentence, it names the card by the card's own title,
 * and it cites nothing and came by no route, as an answer about settings does. Words out of a mail, an invite or a
 * to-do, and words that an AI outside eido wrote, never lead anywhere.
 */
export function cardPointer(
  text: string,
  {
    route,
    readBy,
    cites,
  }: Pick<CoreApiAskResponse, "route" | "readBy"> & { cites: boolean }
): { before: string; kind: ThingKind; after: string } | undefined {
  if (cites || route !== undefined || readBy !== undefined) return undefined
  const [, before, place, kind, after] = POINTER.exec(text) ?? []
  if (
    before === undefined ||
    after === undefined ||
    kind === undefined ||
    !isThingKind(kind) ||
    thingOf(kind).title !== place
  )
    return undefined
  return { before, kind, after }
}

/** The two cards that what eido says of memories may name. */
export const NOTE_ADDRESS = /\(\/\?open=(memories|access)\)/

// What core says of memories with the address of a card in it, whole (core's ask/memories.ts, and
// `CHAT_MEMORY_UNCHANGED` in ask/chat.ts).
const MEMORY_NOTES = [
  "You can delete it in Memories (/?open=memories). I never delete one from a message.",
  "My memories are full. You can delete some in Memories (/?open=memories).",
  "I haven’t saved that as a memory. You can add it in Memories (/?open=memories).",
  "I only remember what you type yourself. You can add it in Memories (/?open=memories).",
  "I haven’t saved the rest. You can add it in Memories (/?open=memories).",
  "A memory can’t change who sees or does what, but a rule can: Who gets what (/?open=access).",
  "I haven’t changed what I remember. You can do that in Memories (/?open=memories).",
]

/**
 * What an answer says of memories, which is its last paragraph, where core did not send it apart: a
 * turn that did nothing else, or one that is read again later. As for `cardPointer`, an answer from
 * the owner's items or from an AI outside eido has none.
 */
export function memoryNoteIn(
  text: string,
  { readBy, cites }: Parameters<typeof cardPointer>[1]
): string | undefined {
  if (cites || readBy !== undefined) return undefined
  const last = text.slice(text.lastIndexOf("\n\n") + 1).trimStart()
  return MEMORY_NOTES.some((note) => last.includes(note)) ? last : undefined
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
