// Invented people, addresses and messages for the replies card. Never real data.
import type {
  CoreApiMailList,
  CoreApiMailThread,
  CoreApiPreparedReplies,
  CoreApiTextsWaiting,
  Intent,
} from "@eido/schemas"
import { reply, type Obligation } from "./ledger"

const id = (digit: string) => digit.repeat(64)
/** A day of October 2026, before the Thursday 22 of `NOW` in ./ledger. */
export const on = (day: number, hour = 9) =>
  new Date(2026, 9, day, hour).toISOString()

export const OWNER = "owner@example.invalid"
export const STUDIO = "studio@example.invalid"
export const DOCS = {
  kai: id("a"),
  marina: id("b"),
  group: id("c"),
  text: id("d"),
  robin: id("e"),
  insurance: id("f"),
  shop: id("1"),
  news: id("2"),
  older: id("3"),
  quote: id("4"),
  file: id("5"),
  loose: id("6"),
} as const

export type Owed = CoreApiMailList["needsReply"][number]
type Row = Owed["row"]
type Sender = CoreApiMailList["others"][number]

const row = (
  documentId: string,
  name: string,
  subject: string,
  day: number,
  over: Partial<Row> = {}
): Row => ({
  kind: "mail",
  documentId,
  sender: {
    name,
    address: `${name.toLowerCase().replaceAll(" ", ".")}@example.invalid`,
  },
  subject,
  date: on(day),
  account: OWNER,
  messages: 1,
  unread: false,
  attachment: false,
  ...over,
})

export const owes = (
  obligationIds: [number, ...number[]],
  of: Row,
  over: Partial<Owed> = {}
): Owed => ({
  row: of,
  obligationId: obligationIds[0],
  obligationIds,
  deadline: null,
  preparation: "ready",
  outOfDate: false,
  drafts: 1,
  copyOnly: null,
  live: null,
  ...over,
})

export const KAI = "kai.mercer@example.invalid"
/** Asked on the 10th and again on the 18th: two obligations, one conversation. */
export const kai = owes(
  [12, 11],
  row(DOCS.kai, "Kai Mercer", "Dinner on Sunday", 18, { messages: 4 }),
  { drafts: 2 }
)
export const marina = owes(
  [21],
  row(DOCS.marina, "Harbor Marina", "Winter storage form", 21, {
    unread: true,
  }),
  { deadline: "2026-10-23" }
)
export const TEXT = "+15550100"
export const text = owes(
  [31],
  row(DOCS.text, "Avery Quinn", "Are you home tonight?", 22, {
    kind: "text",
    chat: `iMessage;-;${TEXT}`,
    sender: { name: "Avery Quinn", address: TEXT },
    account: null,
    unread: null,
  })
)

export type Waiting = CoreApiTextsWaiting["conversations"][number]
export type Brief = NonNullable<Waiting["brief"]>

export const brief = (
  topic: string | null,
  summary: string,
  over: Partial<Brief> = {}
): Brief => ({
  topic,
  summary: [summary],
  outOfDate: false,
  injectionSuspected: false,
  ...over,
})

/** A conversation with one person that asks nothing, unless told otherwise. */
export const waitsFor = (
  handle: string,
  name: string | null,
  day: number,
  over: Partial<Waiting> = {}
): Waiting => ({
  chat: `iMessage;-;${handle}`,
  documentId: id(handle.slice(-1)),
  group: false,
  title: null,
  people: [{ handle, name }],
  since: on(day),
  newestAt: on(day),
  seen: { at: on(day), rowid: day },
  unanswered: 1,
  asks: false,
  brief: null,
  preparation: "ready",
  obligationId: null,
  drafts: 0,
  copyOnly: null,
  live: null,
  ...over,
})

/** The conversation of `text`, which has an owed reply. */
export const averyText = waitsFor(TEXT, "Avery Quinn", 22, {
  documentId: DOCS.text,
  asks: true,
  obligationId: 31,
  drafts: 2,
  brief: brief("Tonight", "Avery asks if you are home."),
})
/** Asked something too long ago for an owed reply, and is in nobody's contacts. */
export const STRANGER = "+15550107"
export const stranger = waitsFor(STRANGER, null, 5, {
  asks: true,
  unanswered: 3,
  preparation: "preparing",
})
export const MIRA = "+15550108"
export const mira = waitsFor(MIRA, "Mira Holt", 21, {
  since: on(19),
  unanswered: 2,
  brief: brief("Hall booking", "The hall is booked for Saturday."),
})
export const club = waitsFor("+15550109", "Tobin Reyes", 20, {
  chat: "iMessage;+;chat900",
  group: true,
  title: "Boat club",
  people: [
    { handle: "+15550109", name: "Tobin Reyes" },
    { handle: MIRA, name: "Mira Holt" },
  ],
  copyOnly: "group",
  brief: brief("Keys", "Tobin left the keys for you."),
})

export const waitingTexts = (
  conversations: Waiting[] = [averyText, stranger, mira, club],
  total = conversations.length
): CoreApiTextsWaiting => ({ conversations, total })

/** The row the mail list has for `conversation`, whose newest line is `line`. */
export const personRow = (conversation: Waiting, line: string): Row => {
  const [person] = conversation.people
  return row(id("9"), person?.name ?? "Nobody", line, 1, {
    kind: "text",
    chat: conversation.chat,
    sender: { name: person?.name ?? null, address: person?.handle ?? null },
    date: conversation.newestAt,
    account: null,
    unread: null,
  })
}

/** The ledger's side of `kai`, `marina` and `text`: when each message came. */
export const ledger: Obligation[] = [
  [12, DOCS.kai, 18, KAI],
  [11, DOCS.older, 10, KAI],
  [21, DOCS.marina, 21, "harbor.marina@example.invalid"],
  [31, DOCS.text, 22, TEXT],
].map(([n, documentId, day, party]) =>
  reply(Number(n), {
    party: String(party),
    source: {
      documentId: String(documentId),
      span: { start: 0, end: 5 },
      occurredAt: on(Number(day)),
    },
  })
)

/** Someone the owner waits for. */
export const boatyard = reply(41, {
  action: "Waiting on Boatyard: Quote for the keel",
  party: "Boatyard",
  direction: "waiting",
  source: {
    documentId: DOCS.quote,
    span: { start: 0, end: 5 },
    occurredAt: on(20),
  },
})

/** What an archive of the messages in `archiveIntent(18)` and `archiveIntent(12)` takes. */
export const ARCHIVE_18 = {
  messages: 18,
  idsHash: "96d038b6ddd71c8b1db6a90c7c5306e1a2ec992cf93d76ab00da1f0de3b5f33c",
}
export const ARCHIVE_12 = {
  messages: 12,
  idsHash: "5ae291f7de7c0375db9243c90d99500d9d0f026f8c02e6ae92f32ebc7893b6be",
}

export const sender = (
  documentId: string,
  name: string,
  over: Partial<Sender> = {}
): Sender => ({
  kind: "mail",
  name,
  address: `${name.toLowerCase().replaceAll(" ", ".")}@example.invalid`,
  own: false,
  messages: 18,
  unread: 0,
  newest: {
    documentId,
    date: on(20),
    subject: `From ${name}`,
    account: OWNER,
  },
  archivable: 18,
  archive: ARCHIVE_18,
  ...over,
})

export const shop = sender(DOCS.shop, "Example Shop", { unread: 3 })

export const mailList: CoreApiMailList = {
  accounts: [
    { id: OWNER, label: "Personal mail", source: "gmail", unreadKnown: true },
  ],
  hasTexts: false,
  hasAttachments: false,
  since: "2026-09-22",
  truncated: false,
  // Core's own order: urgent first, then newest first.
  needsReply: [text, marina, kai],
  people: [
    row(DOCS.robin, "Robin Vale", "Photos from the weekend", 19, {
      unread: true,
    }),
  ],
  deadlines: [
    {
      row: row(DOCS.insurance, "Example Insurance", "Your renewal", 17),
      obligationId: 51,
      action: "Policy renews",
      dueAt: "2026-11-04",
    },
  ],
  others: [shop],
  totals: { messages: 18, senders: 1 },
  notImportant: [
    sender(DOCS.news, "Example News", {
      unread: null,
      archivable: 0,
      archive: null,
    }),
  ],
}

export const emptyList: CoreApiMailList = {
  ...mailList,
  needsReply: [],
  people: [],
  deadlines: [],
  others: [],
  totals: { messages: 0, senders: 0 },
  notImportant: [],
}

export type Prepared = CoreApiPreparedReplies["replies"][number]
export type Preparation = NonNullable<Prepared["preparation"]>

export const YES = "Hi Kai,\n\nSunday works.\n\nThanks"
export const NO = "Hi Kai,\n\nNot this Sunday. How about [[another day]]?"

export const preparation: Preparation = {
  preparedAt: on(18, 10),
  outOfDate: false,
  to: KAI,
  subject: "Re: Dinner on Sunday",
  summary: ["Kai invites you to dinner."],
  ask: { text: "A yes or a no", documentId: DOCS.kai },
  deadline: { text: "by Friday", documentId: DOCS.kai },
  options: [
    { outcome: "Say yes", body: YES, gaps: [] },
    { outcome: "Another day", body: NO, gaps: ["another day"] },
  ],
  related: [
    {
      documentId: DOCS.quote,
      source: "gmail",
      title: "Dinner last month",
      date: "2026-09-12",
      reason: "same_person",
      detail: "Kai Mercer",
    },
    {
      documentId: DOCS.file,
      source: "files",
      title: null,
      date: null,
      reason: "search_match",
      detail: "dinner",
    },
  ],
  injectionSuspected: false,
}

export const preparedFor = (
  obligationId: number,
  over: Partial<Prepared> = {}
): Prepared => ({
  obligationId,
  state: "ready",
  failure: null,
  preparation,
  ...over,
})

type Message = CoreApiMailThread["messages"][number]

export const message = (
  documentId: string,
  day: number,
  body: string,
  over: Partial<Message> = {}
): Message => ({
  documentId,
  fromOwner: false,
  sender: { name: "Kai Mercer", address: KAI },
  to: [{ name: null, address: OWNER }],
  cc: [],
  date: on(day),
  text: body,
  textCut: false,
  unread: false,
  attachments: [],
  signals: [],
  ...over,
})

export const thread: CoreApiMailThread = {
  kind: "mail",
  subject: "Dinner on Sunday",
  account: OWNER,
  total: 4,
  messages: [
    message(id("7"), 2, "First hello"),
    message(id("8"), 3, "Hello back", {
      fromOwner: true,
      sender: { name: null, address: OWNER },
      to: [{ name: "Kai Mercer", address: KAI }],
    }),
    message(DOCS.older, 10, "Dinner on Sunday?"),
    message(DOCS.kai, 18, "Did you see this?"),
  ],
}

export const replyIntent = (body: string, to: string = KAI): Intent => ({
  kind: "email.reply",
  connector: "gmail",
  args: {
    messageId: "m-1",
    messageSha256: DOCS.kai,
    replyAll: false,
    to: [to],
    body,
  },
})

export const draftIntent = (body: string, to: string = KAI): Intent => ({
  kind: "email.draft",
  connector: "gmail",
  args: { to: [to], subject: "Re: Dinner on Sunday", body },
})

export const textIntent = (body: string, to: string = TEXT): Intent => ({
  kind: "messages.send",
  args: {
    conversation: `iMessage;-;${to}`,
    to,
    service: "iMessage",
    text: body,
  },
})

export const archiveIntent = (messages: number, of = "m"): Intent => ({
  kind: "email.archive",
  connector: "gmail",
  args: {
    messageIds: Array.from(
      { length: messages },
      (_, n) => `${of}-${String(n)}`
    ),
  },
})
