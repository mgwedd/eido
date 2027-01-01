import type { AppleClient } from "@eido/gate"
import {
  MAX_APPLE_TARGETS,
  MAX_APPLE_TARGET_TITLE_CHARS,
} from "../connectors/apple/targets"
import { fence, normalizeMaterial, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import { matchWords, stopWords } from "./match-words"
import { shownTime } from "./owners-time"

// The Reminders block of a proposal pack: the open Apple reminders that share a word with the
// owner's request, with the ids `apple.reminder_complete` names (#956). Titles come from the
// owner's Reminders app, so they are untrusted: the block is fenced like the Events block.

/** At most this many reminders are shown. */
export const MAX_REMINDER_LINES = 10
/** The longest reminder id the intent carries (`id`). */
const MAX_REMINDER_ID_CHARS = 1024

export interface ReminderLine {
  id: string
  listId: string
  title: string
  /** The due instant, when the reminder has one. */
  due?: string
}

export interface MatchingReminders {
  /** The shown reminders: best match first. At most `MAX_REMINDER_LINES`. */
  reminders: ReminderLine[]
  /** How many open reminders shared a word with the request, shown or not. */
  matched: number
  /**
   * The two best matches are equally good: they share as many words with the request and cover
   * as large a share of their own title. The request does not say which one it means.
   */
  ambiguous: boolean
  /** A list could not be read, so a reminder that matches may be missing. */
  unread: boolean
}

export interface RemindersRequest {
  client: Pick<AppleClient, "listReminderLists" | "listReminders">
  /** The owner's request text. */
  text: string
  now: Date
}

// The words of a request about a reminder that every such request holds.
const STOP_WORDS = stopWords(
  "reminder reminders remind reminded reminding list " +
    "complete completes completed completing finish finishes finished finishing done mark check tick off"
)

/** An id that would not reach the model unchanged could never be copied back. */
function copyable(id: string): boolean {
  return (
    id.length <= MAX_REMINDER_ID_CHARS &&
    normalizeMaterial(id) === id &&
    !/\p{Cc}/u.test(id)
  )
}

/** Soonest due first; a reminder with no due instant after those with one. */
function byDue(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0
  if (a === undefined) return 1
  if (b === undefined) return -1
  return a < b ? -1 : 1
}

interface Scored {
  score: number
  coverage: number
  line: ReminderLine
}

/**
 * The open reminders of the owner's writable reminder lists whose title shares a word with the
 * request (lowercase, stop words removed), best match first (most shared words, then the largest
 * share of the title covered, then soonest due), at most ten, titles cut at 80 characters. Read from
 * the Helper over the gate's read socket with the request time as `completedSince`, which returns
 * incomplete reminders only. A list the Helper cannot be read for is skipped, so the request is not
 * failed by it: with no reminder listed `apple.reminder_complete` is not offered. A reminder
 * whose id would not reach the model unchanged is never listed.
 */
export async function listMatchingReminders(
  request: RemindersRequest
): Promise<MatchingReminders> {
  const wanted = matchWords(request.text, STOP_WORDS)
  let lists: readonly { id: string; writable: boolean }[]
  try {
    lists = (await request.client.listReminderLists()).calendars
  } catch {
    return { reminders: [], matched: 0, ambiguous: false, unread: true }
  }
  const since = request.now.toISOString()
  let unread = false
  const read = await Promise.all(
    lists
      .filter((l) => l.writable && copyable(l.id))
      .slice(0, MAX_APPLE_TARGETS)
      .map(async (l) => {
        try {
          return (
            await request.client.listReminders({
              listId: l.id,
              completedSince: since,
            })
          ).reminders
        } catch {
          unread = true
          return []
        }
      })
  )
  const scored = read.flat().flatMap((r): Scored[] => {
    if (r.completed || !copyable(r.id)) return []
    const titleWords = matchWords(r.title, STOP_WORDS)
    const shared = [...titleWords].filter((w) => wanted.has(w)).length
    if (shared === 0) return []
    return [
      {
        score: shared,
        coverage: shared / titleWords.size,
        line: {
          id: r.id,
          listId: r.listId,
          title: r.title
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, MAX_APPLE_TARGET_TITLE_CHARS),
          ...(r.due === null ? {} : { due: r.due }),
        },
      },
    ]
  })
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.coverage - a.coverage ||
      byDue(a.line.due, b.line.due) ||
      (a.line.id < b.line.id ? -1 : 1)
  )
  const [first, second] = scored
  return {
    reminders: scored.slice(0, MAX_REMINDER_LINES).map((s) => s.line),
    matched: scored.length,
    ambiguous:
      first !== undefined &&
      second !== undefined &&
      first.score === second.score &&
      first.coverage === second.coverage,
    unread,
  }
}

/**
 * The Reminders block as prompt parts: a header, then one line per reminder with the id the intent
 * carries and its due time on the owner's clock, inside the pack's data fence. No reminders render
 * nothing.
 */
export function renderRemindersBlock(
  list: Pick<MatchingReminders, "reminders" | "matched">,
  timezone: string
): PromptPart[] {
  if (list.reminders.length === 0) return []
  const lines = list.reminders.map(
    (r) =>
      `- id=${r.id} | ${r.title} | listId=${r.listId}${r.due === undefined ? "" : ` | due ${shownTime(r.due, timezone)}`}`
  )
  const header = `## Apple reminders (open, ${String(list.reminders.length)} of ${String(list.matched)} match; id for apple.reminder_complete)`
  return [
    "\n\nApple reminders you may refer to:\n",
    fence(toMaterial([header, ...lines].join("\n"), { source: "document" })),
  ]
}
