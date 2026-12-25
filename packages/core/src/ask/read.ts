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
  substitutePlaceholders,
} from "./answer"
import { createProvisionalStream } from "./stream"
import type { AskResult } from "./types"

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

function readFigures(read: AreaRead): AskFigure[] {
  return [
    { key: "matched", value: read.matched, location: "/coverage/matched" },
    { key: "searched", value: read.searched, location: "/coverage/searched" },
    {
      key: "readInFull",
      value: read.lines.length,
      location: "/coverage/readInFull",
    },
  ]
}

function readResult(
  read: AreaRead,
  status: AskResult["status"],
  answer: string,
  extra: Partial<AskResult> = {}
): AskResult {
  const shown = read.lines.length
  return {
    status,
    answer,
    citations: [],
    coverage: {
      searched: read.searched,
      matched: read.matched,
      readInFull: shown,
      readPartially: 0,
      notRead: read.matched - shown,
      label: `read ${formatCount(shown)} of ${formatCount(read.matched)} matching ${NOUN[read.area]}`,
    },
    facts: { matchCount: read.matched },
    figures: readFigures(read),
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
  const tooLarge = (): AskResult =>
    readResult(read, "refused", "", {
      reason: "the items and the question do not fit the model's context",
    })
  if (tokensOf(content) > options.budgetTokens) return tooLarge()
  const shown = read.lines.length
  const facts = {
    matches: read.matched,
    read: shown,
    searched: read.searched,
  }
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
    if (error instanceof PromptTooLargeError) return tooLarge()
    throw error
  }
  noteUsed(options.memory, block)
  // No item carries a tag, so every tag the model writes is invented and removed.
  const checked = checkTags(
    substitutePlaceholders(answered.text, facts),
    new Set<string>()
  )
  return readResult(
    read,
    "answered",
    claimsAbsence(checked.text)
      ? `No match found in the ${formatCount(shown)} ${noun} read.`
      : checked.text,
    {
      droppedTags: checked.dropped,
      possiblyTruncated: answered.truncationSuspected,
    }
  )
}
