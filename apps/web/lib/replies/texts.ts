import type { CoreApiMailRow, CoreApiTextsWaiting } from "@eido/schemas"
import { oneLine } from "@/lib/replies/plain"
import { count, type Answering, type Waiter } from "@/lib/replies/waiter"

/** A text conversation that waits, as core lists it. */
export type WaitingText = CoreApiTextsWaiting["conversations"][number]

/** One that no reply is owed in: eido prepares no drafts for it, and sends what the owner writes. */
export interface LooseText extends Answering {
  channel: "text"
  obligationId: null
  text: WaitingText
  /** Its newest line, when the mail list has the conversation too. */
  newest: string | null
}

/** What the waiting texts add to the list of replies. */
export interface JoinedTexts {
  /** The owed replies, those on texts with what is known of the conversation. */
  waiters: readonly Waiter[]
  /** The other conversations: the ones that ask something, and the ones that are only unanswered. */
  asking: readonly LooseText[]
  quiet: readonly LooseText[]
  /** The rest of the people, without the conversations that are listed above. */
  people: readonly CoreApiMailRow[]
}

const GROUP_NAMES = 3

/** Who a conversation is with: the owner's own name for them, or the number when there is none. */
export function textName({ group, title, people }: WaitingText): string {
  const names = people.map(({ name, handle }) =>
    oneLine(name, oneLine(handle, "Unknown sender"))
  )
  if (!group) return names[0] ?? "Unknown sender"
  const more = names.length - GROUP_NAMES
  return oneLine(
    title,
    [
      ...names.slice(0, GROUP_NAMES),
      ...(more > 0 ? [`${String(more)} more`] : []),
    ].join(", ") || "Group"
  )
}

/** The one person a conversation is with: who a reply is for. Null in a group. */
const onlyHandle = ({ group, copyOnly, people }: WaitingText): string | null =>
  group || copyOnly === "group" ? null : (people[0]?.handle ?? null)

/**
 * What the reply to a conversation is kept by here. It holds from its first unanswered text to the
 * answer, so words begun before a reply was owed are still there once one is, and the next text
 * after an answer begins anew.
 */
const textId = ({ chat, documentId }: WaitingText) =>
  `text ${chat} ${documentId}`

const looseText = (
  text: WaitingText,
  row: CoreApiMailRow | undefined
): LooseText => ({
  id: textId(text),
  channel: "text",
  obligationId: null,
  doc: text.documentId,
  docs: [text.documentId, ...(row ? [row.documentId] : [])],
  who: textName(text),
  address: onlyHandle(text),
  // Core takes no reply while it has no local model, which is when it prepares nothing.
  copyOnly: text.copyOnly ?? (text.preparation === null ? "service" : null),
  live: text.live,
  text,
  newest: oneLine(row?.subject ?? null, "") || null,
})

/**
 * Puts the waiting texts beside the owed replies, each conversation once. With `loose` off only the
 * owed ones are named: a search or one business is asked for, which the waiting texts do not know.
 */
export function joinTexts(
  waiters: readonly Waiter[],
  people: readonly CoreApiMailRow[],
  texts: readonly WaitingText[],
  { loose }: { loose: boolean }
): JoinedTexts {
  const byChat = new Map(texts.map((text) => [text.chat, text]))
  const joined = waiters.map((waiter) => {
    const text = byChat.get(waiter.chat ?? "")
    return text === undefined
      ? waiter
      : { ...waiter, id: textId(text), who: textName(text), text }
  })
  const owed = new Set(waiters.map(({ chat }) => chat))
  const rows = new Map(people.map((row) => [row.chat, row]))
  const rest = !loose
    ? []
    : texts
        .filter(({ chat }) => !owed.has(chat))
        .map((text) => looseText(text, rows.get(text.chat)))
  const listed = new Set(rest.map(({ text }) => text.chat))
  return {
    waiters: joined,
    asking: rest.filter(({ text }) => text.asks),
    quiet: rest.filter(({ text }) => !text.asks),
    people: people.filter(({ chat }) => !listed.has(chat ?? "")),
  }
}

/** What a row says a conversation is about, and what must be said of that. */
export interface TextGist {
  topic: string | null
  detail: string
  /** Something in it may have steered the summary. */
  steered: boolean
  outOfDate: boolean
}

/** eido's words for a conversation, or its newest line while there are none. */
export function gistOf(
  { brief, unanswered }: WaitingText,
  newest: string | null
): TextGist {
  const summary = oneLine(brief?.summary.join(" ") ?? null, "")
  if (brief === null || summary === "")
    return {
      topic: null,
      detail: newest ?? count(unanswered, "unanswered text"),
      steered: false,
      outOfDate: false,
    }
  return {
    topic: oneLine(brief.topic, "") || null,
    detail: summary,
    steered: brief.injectionSuspected,
    outOfDate: brief.outOfDate,
  }
}
