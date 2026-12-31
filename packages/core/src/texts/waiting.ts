import type { DatabaseSync } from "node:sqlite"
import type { CoreApiTextsSeen } from "@eido/schemas"
import { MESSAGES_CONNECTOR, storedCursor } from "../connectors/messages/sync"
import { tokenize } from "../index/text"
import {
  chatRules,
  isReaction,
  openTexts,
  recentChats,
  textAsks,
} from "../obligations/texts"
import type { Chat, Received, TextRepliesConfig } from "../obligations/texts"
import { peopleReader } from "./people"
import type { ChatPeople, Person } from "./people"

// Which conversations wait for the owner, for catching up. It is wider than the owed replies, which
// are the ones that ask something: here a text that is only unanswered counts too, for longer.

/** A conversation whose newest text is older than this waits no more. */
export const WAITING_DAYS = 30
const DAY_MS = 86_400_000

export interface WaitingConversation {
  /** The ledger's id of the conversation, which its preparation is stored under. */
  threadId: string
  entityId: string
  chat: string
  /** Who is in it; in a group the ones who wrote what is unanswered come first. */
  people: Person[]
  group: boolean
  /** The group's own name. */
  title: string | null
  /** When the oldest unanswered text came. */
  since: string
  /** The document of that text. */
  documentId: string
  /** When the newest one came. */
  newestAt: string
  /** How far the conversation goes now, which is what a Clear of it covers. */
  seen: CoreApiTextsSeen
  /** How many texts are unanswered. */
  unanswered: number
  /** Whether one of them asks something. The others are only unanswered. */
  asks: boolean
}

/** Longer than this says something, whatever its words are. */
const MAX_CLOSING_WORDS = 8
/** Said to end an exchange, as words alone: punctuation and emoji are gone by then. */
const CLOSING = new RegExp(
  `^(?:(?:${[
    "o?k(?:ay|k+)?",
    "k+",
    "(?:many )?thanks?(?: (?:a lot|so much|again|you|u|in advance))*",
    "thx|ty|tysm|tnx|cheers",
    "(?:so|very) much",
    "np|no (?:problem|prob|worries)|yw|you ?a?re(?: very)? welcome|anytime|my pleasure",
    "(?:sounds|looks|all) (?:good|great|perfect)|good|great|perfect|cool|nice|awesome|lovely|wonderful|excellent|amazing|fine|super|sweet",
    "got (?:it|you|ya)|gotcha|will do|understood|noted|makes sense|deal|done",
    "yes|yep|yeah|yup|sure|of course|absolutely|definitely",
    "(?:ha){2,}h?|(?:he){2,}h?|lo+l|lmao|rofl",
    "see (?:you|ya|u)(?: (?:soon|then|there|later|tomorrow|tonight))*|good ?night|gn|bye+(?: bye+)?|talk soon|ttyl|take care",
    "never ?mind|nvm|forget it",
    "love (?:it|you|u|ya)|xo+(?:xo+)*|x+",
    "danke(?: (?:dir|euch|schon|sehr))*|vielen dank|alles klar|passt|bis (?:dann|bald|morgen|spater)|gerne?",
    "merci(?: beaucoup)?|d accord|parfait|de rien|a (?:bientot|demain|plus)",
    "(?:muchas )?gracias|vale|perfecto|de nada|hasta luego|grazie|prego|va bene",
  ].join("|")})(?: |$))+$`,
  "u"
)

/** Whether a text ends an exchange and wants no answer: "ok", "thanks", an emoji, a reaction. */
export function isClosingRemark(body: string): boolean {
  if (isReaction(body)) return true
  if (textAsks(body)) return false
  const words = tokenize(body)
  return (
    words.length === 0 ||
    (words.length <= MAX_CLOSING_WORDS && CLOSING.test(words.join(" ")))
  )
}

/** The threads where the owner marked an owed reply as done, and when. */
function settledThreads(db: DatabaseSync): Map<string, number> {
  return new Map(
    db
      .prepare(
        `SELECT o.thread_id, max(o.updated_at) AS at FROM obligations o
         JOIN documents d ON d.sha256 = o.doc_id
         WHERE d.source = ? AND o.direction = 'owed' AND o.status = 'done'
           AND o.resolution_reason IS NULL GROUP BY o.thread_id`
      )
      .all(MESSAGES_CONNECTOR)
      .map((row) => [String(row["thread_id"]), Date.parse(String(row["at"]))])
  )
}

/** Who a conversation is with. Until the gate has said, the ones who wrote are all that is known. */
function whoIn(
  known: ChatPeople | undefined,
  received: readonly Received[],
  direct: boolean
): Pick<WaitingConversation, "people" | "group" | "title"> {
  const writers = [...new Set(received.map(({ sender }) => sender))]
  if (known === undefined)
    return {
      people: writers.map((handle) => ({ handle, name: null })),
      group: !direct,
      title: null,
    }
  const wrote = new Set(writers.map((handle) => handle.toLowerCase()))
  const isWriter = ({ handle }: Person): boolean =>
    wrote.has(handle.toLowerCase())
  return {
    people: [
      ...known.people.filter(isWriter),
      ...known.people.filter((person) => !isWriter(person)),
    ],
    group: known.group,
    title: known.title,
  }
}

/**
 * How far a conversation goes: its newest text, whoever wrote it, and the last message on the Mac
 * that was read. One of its own can be later than that while a run is still storing pages.
 */
function seenOf(
  { messages }: Chat,
  now: Date,
  readTo: number
): CoreApiTextsSeen {
  let at = 0
  let rowid = readTo
  for (const message of messages) {
    if (message.at <= now.getTime()) at = Math.max(at, message.at)
    rowid = Math.max(rowid, message.macRowid ?? 0)
  }
  return { at: new Date(at).toISOString(), rowid }
}

/** The conversations that wait: the ones that ask something first, then by the newest text. */
export function waitingConversations(
  now: Date,
  cfg: TextRepliesConfig
): WaitingConversation[] {
  const { db } = cfg
  const chats = recentChats(db, new Date(now.getTime() - WAITING_DAYS * DAY_MS))
  const rules = chatRules(now, cfg)
  const people = peopleReader(db)
  const settled = settledThreads(db)
  const readTo = storedCursor(db)?.rowid ?? 0
  const waiting: WaitingConversation[] = []
  for (const chat of chats.values()) {
    const { received, asking } = openTexts(chat, rules)
    // An "ok" to what the owner wrote is not what waits, and neither is one that ends it all.
    const first = received.findIndex(({ body }) => !isClosingRemark(body))
    if (first < 0) continue
    const open = received.slice(first)
    const [oldest] = open
    const newest = open.at(-1)
    if (oldest === undefined || newest === undefined) continue
    if (asking === undefined && isClosingRemark(newest.body)) continue
    if ((settled.get(chat.threadId) ?? -Infinity) >= newest.ingestedAt) continue
    waiting.push({
      threadId: chat.threadId,
      entityId: chat.entityId,
      chat: chat.chat,
      ...whoIn(people(chat.chat), received, rules.isDirect(chat.chat)),
      since: new Date(oldest.at).toISOString(),
      documentId: oldest.sha256,
      newestAt: new Date(newest.at).toISOString(),
      seen: seenOf(chat, now, readTo),
      unanswered: open.length,
      asks: asking !== undefined,
    })
  }
  return waiting.sort(
    (a, b) =>
      Number(b.asks) - Number(a.asks) || b.newestAt.localeCompare(a.newestAt)
  )
}
