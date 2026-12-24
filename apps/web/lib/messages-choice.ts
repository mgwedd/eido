// The choice of conversations as the owner edits it: one row per person or group, the quick
// choices, and what a change opens and closes. `messagesScope` in @eido/schemas decides what is
// open; nothing here works it out a second way.
import {
  MAX_OPEN_CONVERSATIONS,
  messagesScope,
  type GateMessagesAllowlist,
  type GateMessagesConversations,
  type MessagesConversation,
} from "@eido/schemas"

/** One conversation as the gate lists it, with why it is open now and its Contacts names. */
export type ConversationEntry =
  GateMessagesConversations["conversations"][number]

export type NamedHandle = { handle: string; name: string | null }

/** One person with all their direct chats, or one group. */
export type MessagesRow = {
  key: string
  group: boolean
  /** The person's Contacts name or the group's own title; null when there is none. */
  title: string | null
  handles: readonly NamedHandle[]
  /** Newest first, as the reader lists them. */
  chats: readonly MessagesConversation[]
  /** What the search looks through, folded. */
  words: string
}

/** What the owner has chosen so far, before it is signed. */
export type Choice = {
  picked: ReadonlySet<string>
  /** The signed rule `everyoneWrittenTo`. */
  everyone: boolean
  except: ReadonlySet<string>
}

const NONE: ReadonlySet<string> = new Set()

const fold = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()

/** The rows in the reader's order. Two numbers are two rows, even when they carry one name. */
export function rowsOf(entries: readonly ConversationEntry[]): MessagesRow[] {
  const found = new Map<
    string,
    { names: ReadonlyMap<string, string>; chats: MessagesConversation[] }
  >()
  for (const { conversation, names } of entries) {
    const { style, participants, guid } = conversation
    const key =
      style === "direct" && participants.length === 1
        ? `person ${participants.join()}`
        : guid
    const row = found.get(key)
    if (row !== undefined) row.chats.push(conversation)
    else
      found.set(key, {
        names: new Map(names.map(({ handle, name }) => [handle, name])),
        chats: [conversation],
      })
  }
  return [...found].flatMap(([key, { names, chats }]) => {
    const [first] = chats
    if (first === undefined) return []
    const group = first.style === "group"
    const handles = first.participants.map((handle) => ({
      handle,
      name: names.get(handle) ?? null,
    }))
    const [only] = handles
    const title =
      group || only === undefined
        ? first.displayName
        : handles.length === 1
          ? only.name
          : null
    return {
      key,
      group,
      title,
      handles,
      chats,
      words: fold(
        [title ?? "", ...handles.flatMap((h) => [h.name ?? "", h.handle])].join(
          "\n"
        )
      ),
    }
  })
}

/** "Sam Rivera +15555550101", or the handle alone. */
export const handleLabel = ({ handle, name }: NamedHandle): string =>
  name === null ? handle : `${name} ${handle}`

/** What a row is called where there is one line for it: always with its handles. */
export function rowLabel(row: MessagesRow): string {
  if (!row.group && row.handles.length === 1)
    return row.handles.map(handleLabel).join()
  const handles = row.handles.map(handleLabel).join(", ")
  const parts = [row.title ?? "", handles].filter((part) => part !== "")
  return parts.length > 0
    ? parts.join(": ")
    : row.chats.map((chat) => chat.guid).join()
}

/** Whether the row fits the search: any part of a name, a title or a handle, digits without spaces. */
export function rowMatches(row: MessagesRow, query: string): boolean {
  const text = fold(query.trim())
  if (text === "" || row.words.includes(text)) return true
  const digits = text.replace(/[\s().-]/gu, "")
  return (
    /^\+?\d{2,}$/u.test(digits) &&
    row.handles.some(({ handle }) =>
      handle.replace(/[\s().-]/gu, "").includes(digits)
    )
  )
}

export const choiceOf = (allowlist: GateMessagesAllowlist): Choice => ({
  picked: new Set(allowlist.conversations),
  everyone: allowlist.everyoneWrittenTo === true,
  except: new Set(allowlist.except),
})

const guidsOf = (entries: readonly ConversationEntry[]) =>
  entries.map((entry) => entry.conversation.guid)

/**
 * The choice as it is signed, in the reader's order. A conversation the reader does not list now
 * stays as `signed` has it, since the owner did not change it: a pick stays a pick, and an
 * exception goes on holding when that conversation comes back. The gate refuses any other.
 */
export function allowlistOf(
  choice: Choice,
  entries: readonly ConversationEntry[],
  signed: GateMessagesAllowlist
): GateMessagesAllowlist {
  const known = new Set([
    ...guidsOf(entries),
    ...signed.conversations,
    ...(signed.except ?? []),
  ])
  const conversations = [...known].filter((guid) => choice.picked.has(guid))
  if (!choice.everyone) return { conversations }
  const except = [...known].filter(
    (guid) => choice.except.has(guid) && !choice.picked.has(guid)
  )
  return {
    conversations,
    everyoneWrittenTo: true,
    ...(except.length === 0 ? {} : { except }),
  }
}

const conversationsOf = (entries: readonly ConversationEntry[]) =>
  entries.map((entry) => entry.conversation)

const openIn = (choice: Choice, entries: readonly ConversationEntry[]) =>
  messagesScope(
    {
      conversations: [...choice.picked],
      ...(choice.everyone ? { everyoneWrittenTo: true } : {}),
      except: [...choice.except],
    },
    conversationsOf(entries)
  )

const without = (from: ReadonlySet<string>, guids: readonly string[]) => {
  const kept = new Set(from)
  for (const guid of guids) kept.delete(guid)
  return kept
}

/**
 * Opens a row that is closed or partly open, and closes one that is open, always with all its
 * chats. Closing a row the rule still opens makes its number or address an exception to it; another
 * number or address of the same person is a row of its own.
 */
export function toggleRow(
  choice: Choice,
  row: MessagesRow,
  entries: readonly ConversationEntry[]
): Choice {
  const guids = row.chats.map((chat) => chat.guid)
  const open = openIn(choice, entries)
  if (guids.every((guid) => open.has(guid))) {
    const unpicked = { ...choice, picked: without(choice.picked, guids) }
    const rest = openIn(unpicked, entries)
    return guids.some((guid) => rest.has(guid))
      ? { ...unpicked, except: new Set([...choice.except, ...guids]) }
      : unpicked
  }
  const allowed = { ...choice, except: without(choice.except, guids) }
  const byRule = openIn(allowed, entries)
  return {
    ...allowed,
    picked: new Set([
      ...choice.picked,
      ...guids.filter((guid) => !byRule.has(guid)),
    ]),
  }
}

/** Whether one more press on the row would ask for a list longer than the gate takes. */
export function rowLocked(
  choice: Choice,
  row: MessagesRow,
  open: RowOpen
): boolean {
  const list = open === "all" ? choice.except : choice.picked
  if (open === "all" && !choice.everyone) return false
  const more = row.chats.filter((chat) => !list.has(chat.guid)).length
  return more > 0 && list.size + more > MAX_OPEN_CONVERSATIONS
}

export type RowOpen = "all" | "some" | "none"

export function rowOpen(
  row: MessagesRow,
  open: ReadonlyMap<string, unknown>
): RowOpen {
  const count = row.chats.filter((chat) => open.has(chat.guid)).length
  if (count === 0) return "none"
  return count === row.chats.length ? "all" : "some"
}

/** The choice with its people closed again and its groups kept: what a second press on a chip does. */
export function withoutPeople(
  choice: Choice,
  rows: readonly MessagesRow[]
): Choice {
  const groups = new Set(
    rows
      .filter((row) => row.group)
      .flatMap((row) => row.chats.map((chat) => chat.guid))
  )
  return {
    picked: new Set([...choice.picked].filter((guid) => groups.has(guid))),
    everyone: false,
    except: NONE,
  }
}

export type QuickChoice = "everyone" | "month" | "year" | "none"

const DAYS = { month: 30, year: 365 } as const
const DAY_MS = 86_400_000

/**
 * The choice a chip sets. It replaces the people and leaves the groups, which are only ever
 * picked one by one; `none` closes those too.
 */
export function quickChoice(
  quick: QuickChoice,
  choice: Choice,
  rows: readonly MessagesRow[],
  now: Date
): Choice {
  if (quick === "none") return { picked: NONE, everyone: false, except: NONE }
  const groups = withoutPeople(choice, rows)
  if (quick === "everyone") return { ...groups, everyone: true }
  const picked = new Set(groups.picked)
  const since = now.getTime() - DAYS[quick] * DAY_MS
  for (const row of rows) {
    const [only] = row.handles
    const recent = row.chats.some(
      ({ lastMessageAt }) =>
        lastMessageAt !== null && Date.parse(lastMessageAt) >= since
    )
    if (row.group || row.handles.length !== 1 || !only?.name || !recent)
      continue
    if (picked.size + row.chats.length > MAX_OPEN_CONVERSATIONS) break
    for (const chat of row.chats) picked.add(chat.guid)
  }
  return { ...groups, picked }
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((item) => b.has(item))

export const sameChoice = (a: Choice, b: Choice): boolean =>
  a.everyone === b.everyone &&
  sameSet(a.picked, b.picked) &&
  sameSet(a.except, b.except)

/** Whether the reader is new enough to say whom the owner wrote to, so the rule can open anyone. */
export const knowsWrittenTo = (
  entries: readonly ConversationEntry[]
): boolean =>
  entries.some((entry) => entry.conversation.writtenTo !== undefined)

/** A row, or the part of its chats that one section of the review is about. */
export type RowPart = {
  row: MessagesRow
  chats: readonly MessagesConversation[]
}

export type ChoiceChange = {
  opens: readonly RowPart[]
  closes: readonly RowPart[]
  stays: readonly RowPart[]
  /** People the rule must not open, and whom nothing else opens. */
  excepted: readonly RowPart[]
  /** Conversations the reader does not list now, which have no name to show. */
  unlisted: { closes: number; stays: number }
  /** The rule or its exceptions differ from what is signed. */
  rule: boolean
}

/** What signing `next` in place of `signed` does, to the conversations the reader reports now. */
export function changeOf(
  signed: GateMessagesAllowlist,
  next: GateMessagesAllowlist,
  entries: readonly ConversationEntry[],
  rows: readonly MessagesRow[]
): ChoiceChange {
  const conversations = conversationsOf(entries)
  const before = messagesScope(signed, conversations)
  const after = messagesScope(next, conversations)
  const except = new Set(next.except)
  const listed = new Set(guidsOf(entries))
  const unlisted = signed.conversations.filter((guid) => !listed.has(guid))
  const stays = unlisted.filter((guid) => after.has(guid)).length
  const part = (fits: (guid: string) => boolean): RowPart[] =>
    rows.flatMap((row) => {
      const chats = row.chats.filter((chat) => fits(chat.guid))
      return chats.length === 0 ? [] : [{ row, chats }]
    })
  return {
    opens: part((guid) => after.has(guid) && !before.has(guid)),
    closes: part((guid) => before.has(guid) && !after.has(guid)),
    stays: part((guid) => before.has(guid) && after.has(guid)),
    excepted: part((guid) => except.has(guid) && !after.has(guid)),
    unlisted: { closes: unlisted.length - stays, stays },
    rule:
      signed.everyoneWrittenTo !== next.everyoneWrittenTo ||
      !sameSet(new Set(signed.except), except),
  }
}

const closing = (change: ChoiceChange) =>
  change.closes.length + change.unlisted.closes

/** Whether there is anything to sign. */
export const differs = (change: ChoiceChange): boolean =>
  change.opens.length > 0 || closing(change) > 0 || change.rule

/** "3 to open · 1 to close". */
export function changeText(change: ChoiceChange): string {
  const parts = [
    change.opens.length > 0 ? `${change.opens.length} to open` : "",
    closing(change) > 0 ? `${closing(change)} to close` : "",
  ].filter((text) => text !== "")
  if (parts.length > 0) return parts.join(" · ")
  return change.rule ? "Only the rule changes" : "No changes"
}

/** The signed rule in one sentence. */
export function ruleText(
  next: GateMessagesAllowlist,
  signed: GateMessagesAllowlist,
  excepted: readonly RowPart[]
): string {
  if (next.everyoneWrittenTo === true) {
    const [first] = excepted
    const but =
      first === undefined
        ? ""
        : excepted.length === 1
          ? `, except ${rowLabel(first.row)}`
          : `, except ${excepted.length} people`
    const covers =
      first === undefined
        ? ""
        : " An exception covers one number or address. Another one of the same person is a conversation of its own."
    return `Eido reads everyone you have written to or write to later${but}, and only the groups you pick.${covers}`
  }
  if (signed.everyoneWrittenTo === true)
    return "Eido reads only the ones you picked, and nobody you write to later."
  return next.conversations.length === 0
    ? "Eido reads no texts."
    : "Eido reads only the ones you picked."
}
