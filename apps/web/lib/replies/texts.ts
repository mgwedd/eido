import type { CoreApiMailRow, CoreApiTextsWaiting } from "@eido/schemas"
import { oneLine } from "@/lib/replies/plain"
import { count, type Waiter } from "@/lib/replies/waiter"

/** A text conversation that waits, as core lists it. */
export type WaitingText = CoreApiTextsWaiting["conversations"][number]

/** One that no reply is owed in: eido prepares no drafts for it and cannot send to it. */
export interface LooseText {
  text: WaitingText
  who: string
  /** Its newest line, when the mail list has the conversation too. */
  newest: string | null
  /** The messages of it that are known by now, for an address that names one. */
  docs: readonly string[]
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
export const onlyHandle = ({
  group,
  copyOnly,
  people,
}: WaitingText): string | null =>
  group || copyOnly === "group" ? null : (people[0]?.handle ?? null)

/** Whether a row of the mail list is this conversation: the same newest text, from one of its people. */
const isSame = (row: CoreApiMailRow, { newestAt, people }: WaitingText) =>
  row.kind === "text" &&
  Date.parse(row.date ?? "") === Date.parse(newestAt) &&
  people.some(
    ({ handle }) => handle.toLowerCase() === row.sender.address?.toLowerCase()
  )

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
  const owed = new Map(
    texts.flatMap((text) =>
      text.obligationId === null ? [] : [[text.obligationId, text]]
    )
  )
  const joined = waiters.map((waiter) => {
    const [text] = waiter.obligationIds.flatMap((id) => owed.get(id) ?? [])
    return text === undefined
      ? waiter
      : { ...waiter, who: textName(text), text }
  })
  const taken = new Set(joined.map(({ text }) => text))
  const rest = !loose
    ? []
    : texts
        .filter((text) => !taken.has(text))
        .map((text): LooseText => {
          const row = people.find((row) => isSame(row, text))
          return {
            text,
            who: textName(text),
            newest: oneLine(row?.subject ?? null, "") || null,
            docs: [text.documentId, ...(row ? [row.documentId] : [])],
          }
        })
  return {
    waiters: joined,
    asking: rest.filter(({ text }) => text.asks),
    quiet: rest.filter(({ text }) => !text.asks),
    people: people.filter((row) => !rest.some(({ text }) => isSame(row, text))),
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
