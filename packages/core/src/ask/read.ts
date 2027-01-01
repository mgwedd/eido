import type { DatabaseSync } from "node:sqlite"
import type { AskFigure } from "@eido/schemas"
import { THINGS_CONNECTOR, THINGS_MIME } from "../connectors/things/sync"
import { listMatchingEvents } from "../context/events"
import { listOpenTodos } from "../context/todos"
import { shownSpan, shownTime } from "../context/owners-time"
import type { ToolArea } from "../context/tools"
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import { PromptTooLargeError } from "../inference/errors"
import {
  ESTIMATE_BOUNDARY,
  MATERIAL_RULES,
  fence,
  plainContent,
  toMaterial,
} from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import type { ModelClient } from "../inference/types"
import { tokenize } from "../index/text"
import {
  NO_MEMORIES,
  memoryBlock,
  memoryBudget,
  noteUsed,
} from "../memory/prompt"
import type { PromptMemories } from "../memory/prompt"
import {
  checkTags,
  claimsAbsence,
  formatCount,
  onlyReason,
  readerOf,
  saysNoMatch,
  substitutePlaceholders,
  withAlsoAsked,
} from "./answer"
import type { OpenOutside } from "./outside-turn"
import { createProvisionalStream } from "./stream"
import type { AskResult, OutsideAnswer } from "./types"

// The read route of a routed Ask turn (#1295): the router said the owner asks to open one item in
// an area. Code reads the area's matching items from the index, the way the proposal pack's Todos
// and Events blocks do, and one local `ask.answer` call answers from them. The items are fenced as
// tool results: their titles come from Things or a calendar, so they are content, never
// instructions. The answer step has no tools and no proposals, so an instruction inside an item has
// nothing to call. Code computes every count; the model writes placeholders.

/** One area's matching items, read by code. */
export interface AreaRead {
  area: "things" | "calendar"
  /** The item lines shown to the model, best match first. */
  lines: string[]
  /** The document behind each line. */
  documents: string[]
  /** How many items matched the question, shown or not. */
  matched: number
  /** How many items the read looked through. */
  searched: number
}

/** The plural noun the answer and the coverage label use for an area's items. */
const NOUN = { things: "open to-dos", calendar: "calendar events" } as const

const COUNT_OPEN_TODOS = `SELECT COUNT(*) AS n
  FROM document_heads h
  JOIN documents d ON d.sha256 = h.sha256
  JOIN things_todo_facts f ON f.sha256 = h.sha256
  WHERE h.source = ? AND d.mime = ? AND f.status = 'open'`

const COUNT_EVENTS = `SELECT COUNT(*) AS n
  FROM document_heads h
  JOIN calendar_event_facts f ON f.sha256 = h.sha256 AND f.source = h.source`

function count(db: DatabaseSync, sql: string, ...params: string[]): number {
  const n = db.prepare(sql).get(...params)?.["n"]
  return typeof n === "number" ? n : 0
}

/**
 * The matching items of `area` for `question`. Things reads the open to-dos, calendar the current
 * events; email and files are documents the search already reads with citations, so they get
 * `null` and the turn runs the search. Dates and times are shown on the clock of
 * `timezone`, the owner's.
 */
export function readArea(
  db: DatabaseSync,
  area: ToolArea,
  question: string,
  now: Date,
  timezone: string
): AreaRead | null {
  if (area === "things") {
    const list = listOpenTodos(db, question)
    return {
      area,
      lines: list.todos.map(
        (t) =>
          `- ${t.title}${t.due === undefined ? "" : ` | due ${shownTime(t.due, timezone)}`}`
      ),
      documents: list.todos.map((t) => t.documentId),
      matched: list.matched,
      searched: count(db, COUNT_OPEN_TODOS, THINGS_CONNECTOR, THINGS_MIME),
    }
  }
  if (area === "calendar") {
    const list = listMatchingEvents(db, question, now, timezone)
    return {
      area,
      lines: list.events.map(
        (e) =>
          `- ${e.title} | ${shownSpan(e, timezone)}${e.allDay ? " | all-day" : ""}`
      ),
      documents: list.events.map((e) => e.documentId),
      matched: list.matched,
      searched: count(db, COUNT_EVENTS),
    }
  }
  return null
}

/** Stable across requests, so the server's prompt cache keeps it. */
export const READ_SYSTEM = [
  "You answer the owner's question from the items below, and from nothing else.",
  "Never write a count of items. Write {matches} for the number of matching items and {read} for the number listed.",
  'If the items do not answer the question, say "no match found". Never say that something does not exist.',
  "You have no tools and cannot change anything: never offer, promise or claim to send, create, change or delete anything.",
  MATERIAL_RULES,
].join("\n")

const READ_REMINDER =
  'Answer from the items above and nothing else. Write {matches} and {read} in place of counts. If the items do not answer the question, say "no match found".'

function readFigures(read: AreaRead, readInFull: number): AskFigure[] {
  return [
    { key: "matched", value: read.matched, location: "/coverage/matched" },
    { key: "searched", value: read.searched, location: "/coverage/searched" },
    { key: "readInFull", value: readInFull, location: "/coverage/readInFull" },
  ]
}

/** How many items the answer's writer had every word of, and a part of. */
type ItemsRead = { inFull: number; partially: number }

function readResult(
  read: AreaRead,
  status: AskResult["status"],
  answer: string,
  extra: Partial<AskResult> = {},
  { inFull, partially }: ItemsRead = {
    inFull: read.lines.length,
    partially: 0,
  }
): AskResult {
  const label = `read ${formatCount(inFull)} of ${formatCount(read.matched)} matching ${NOUN[read.area]}`
  return {
    status,
    answer,
    citations: [],
    coverage: {
      searched: read.searched,
      matched: read.matched,
      readInFull: inFull,
      readPartially: partially,
      notRead: read.matched - inFull - partially,
      label:
        partially === 0
          ? label
          : `${label} in full and a part of ${formatCount(partially)}`,
    },
    facts: { matchCount: read.matched },
    figures: readFigures(read, inFull),
    followUps: [],
    droppedTags: [],
    possiblyTruncated: false,
    route: "read",
    ...extra,
  }
}

/**
 * Answers a read turn from `read`. No match is answered by code; otherwise one local `ask.answer`
 * call reads the fenced items and the question. An answer that claims something is absent is
 * replaced by code, as the search's is. `onText` hears the answer while the local model writes it.
 * With `outside`, an AI outside eido answers where the owner's rules say so, as for a search.
 */
export async function readTurn(
  question: string,
  read: AreaRead,
  options: {
    budgetTokens: number
    /** The owner's date, time and zone (`nowLine`). */
    now: string
    charsPerToken?: number
    onText?: (delta: string) => void
    /** What the owner told eido about how they like things. */
    memory?: PromptMemories
    outside?: OpenOutside
  },
  client: ModelClient
): Promise<AskResult> {
  const noun = NOUN[read.area]
  if (read.matched === 0)
    return readResult(
      read,
      "no_match",
      `No match found in ${formatCount(read.searched)} ${noun}.`
    )
  const shown = read.lines.length
  const facts = {
    matches: read.matched,
    read: shown,
    searched: read.searched,
  }
  /** The result for one answer's text. No item carries a tag the owner sees, so every tag goes. */
  const finish = (
    text: string,
    items: ItemsRead,
    extra: Partial<AskResult>,
    putBack: (text: string) => string = (same) => same
  ): AskResult => {
    const count = items.inFull + items.partially
    const checked = checkTags(
      substitutePlaceholders(text, { ...facts, read: count }),
      new Set<string>()
    )
    return readResult(
      read,
      "answered",
      claimsAbsence(checked.text)
        ? `No match found in the ${formatCount(count)} ${noun} read.`
        : putBack(checked.text),
      { droppedTags: checked.dropped, ...extra },
      items
    )
  }
  const turn = await options.outside?.(
    read.documents.map((documentId, index) => ({
      tag: `M${String(index + 1)}`,
      documentId,
    })),
    new Set(tokenize(question))
  )
  const fromOutside = (answer: OutsideAnswer): AskResult =>
    withAlsoAsked(
      finish(
        answer.text,
        answer.read,
        {
          droppedTags: checkTags(answer.text, new Set(answer.tags)).dropped,
          possiblyTruncated: answer.cutShort,
          readBy: readerOf(answer),
        },
        answer.putBack
      ),
      turn
    )
  const before = await turn?.before?.()
  if (before !== undefined && "unavailable" in before)
    return withAlsoAsked(
      readResult(read, "refused", "", {
        reason: onlyReason(before.unavailable, before.why),
      }),
      turn
    )
  if (before !== undefined) return fromOutside(before.answer)
  const charsPerToken = options.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN
  const contentWith = (memories: string): PromptPart[] => [
    `## ${noun} (${formatCount(read.lines.length)} of ${formatCount(read.matched)} match)\n`,
    fence(toMaterial(read.lines.join("\n"), { source: "tool" })),
    `${memories === "" ? "" : `\n\n${memories}`}\n\n${options.now}\nQuestion: ${question}\n\n${READ_REMINDER}`,
  ]
  const tokensOf = (parts: PromptPart[]): number =>
    estimateTokens(READ_SYSTEM, charsPerToken) +
    estimateTokens(plainContent(parts, ESTIMATE_BOUNDARY), charsPerToken)
  let block =
    options.memory === undefined
      ? NO_MEMORIES
      : memoryBlock(
          options.memory.known(),
          memoryBudget(options.budgetTokens),
          charsPerToken
        )
  let content = contentWith(block.text)
  // The items and the question come first.
  if (tokensOf(content) > options.budgetTokens) {
    block = NO_MEMORIES
    content = contentWith("")
  }
  /** Too long for the Mac's model, or no answer from it: one outside may have one. */
  const orOutside = async (own: () => AskResult): Promise<AskResult> => {
    const after = await turn?.after()
    return after === undefined ? withAlsoAsked(own(), turn) : fromOutside(after)
  }
  const tooLarge = (): AskResult =>
    readResult(read, "refused", "", {
      reason: "the items and the question do not fit the model's context",
    })
  if (tokensOf(content) > options.budgetTokens) return orOutside(tooLarge)
  const stream =
    options.onText === undefined
      ? undefined
      : createProvisionalStream(facts, options.onText)
  let answered
  try {
    answered = await client.complete(
      {
        kind: "ask.answer",
        system: READ_SYSTEM,
        messages: [{ role: "user", content }],
        ...(block.used.length > 0 ? { onMac: true } : {}),
        temperature: 0,
      },
      stream === undefined ? undefined : { onText: stream.push }
    )
  } catch (error) {
    if (error instanceof PromptTooLargeError) return orOutside(tooLarge)
    throw error
  }
  const { text, truncationSuspected } = answered
  const own = (): AskResult => {
    noteUsed(options.memory, block)
    return finish(
      text,
      { inFull: shown, partially: 0 },
      { possiblyTruncated: truncationSuspected }
    )
  }
  return saysNoMatch(text) || claimsAbsence(text)
    ? orOutside(own)
    : withAlsoAsked(own(), turn)
}
