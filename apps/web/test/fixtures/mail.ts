// Invented people, addresses and mail for the Mail page's tests. Never real data.
import type {
  CoreApiMailList,
  CoreApiMailThread,
  CoreApiPreparedReplies,
  Intent,
} from "@eido/schemas"

/** The day the fixtures are seen on: a Wednesday. */
export const MAIL_NOW = new Date(2026, 11, 9, 10, 0)

const id = (digit: string) => digit.repeat(64)
const at = (day: number, hour = 9) =>
  new Date(2026, 11, day, hour, 0).toISOString()

export const PERSONAL = "owner@example.invalid"
export const DOCS = {
  roof: id("a"),
  receipts: id("b"),
  dishwasher: id("c"),
  permission: id("d"),
  photos: id("e"),
  insurance: id("f"),
  shop: id("1"),
  news: id("2"),
  quote: id("3"),
  letter: id("4"),
  pdf: id("5"),
  group: id("6"),
} as const

type Owed = CoreApiMailList["needsReply"][number]
type Row = Owed["row"]

const row = (
  documentId: string,
  name: string,
  subject: string,
  day: number,
  rest: Partial<Row> = {}
): Row => ({
  kind: "mail",
  documentId,
  sender: {
    name,
    address: `${name.split(" ")[0]?.toLowerCase() ?? "someone"}@example.invalid`,
  },
  subject,
  date: at(day),
  account: PERSONAL,
  messages: 1,
  unread: false,
  attachment: false,
  ...rest,
})

const owed = (obligationId: number, rest: Partial<Owed>, of: Row): Owed => ({
  row: of,
  obligationId,
  obligationIds: [obligationId],
  deadline: null,
  preparation: "ready",
  outOfDate: false,
  drafts: 1,
  copyOnly: null,
  live: null,
  ...rest,
})

export const roofReply = owed(
  11,
  { obligationIds: [11, 12], deadline: "2026-12-11", drafts: 3 },
  row(DOCS.roof, "Dana Roofer", "Start the roof on the 12th or the 19th?", 7, {
    messages: 6,
  })
)

/** A group conversation: its draft can only be copied. */
export const groupReply = owed(
  15,
  { copyOnly: "group" },
  row(DOCS.group, "Street group", "Who can take the bins on Friday?", 8, {
    kind: "text",
    account: null,
    unread: null,
    messages: 9,
  })
)

const sender = (
  documentId: string,
  name: string,
  messages: number,
  archivable: number,
  rest: Partial<CoreApiMailList["others"][number]> = {}
): CoreApiMailList["others"][number] => ({
  kind: "mail",
  name,
  address: `${name.toLowerCase().replaceAll(" ", ".")}@example.invalid`,
  own: false,
  messages,
  unread: 0,
  newest: {
    documentId,
    date: at(8),
    subject: `News from ${name}`,
    account: PERSONAL,
  },
  archivable,
  ...rest,
})

export const shopSender = sender(DOCS.shop, "Example Shop", 18, 18)

export const mailList: CoreApiMailList = {
  accounts: [
    {
      id: PERSONAL,
      label: "personal mail",
      source: "gmail",
      unreadKnown: true,
    },
    {
      id: "studio@example.invalid",
      label: "studio mail",
      source: "proton",
      unreadKnown: false,
    },
  ],
  hasTexts: true,
  hasAttachments: true,
  since: "2026-11-09",
  truncated: false,
  needsReply: [
    roofReply,
    owed(
      13,
      {},
      row(
        DOCS.receipts,
        "Lee Accountant",
        "Needs the Q3 receipts for the studio",
        6
      )
    ),
    owed(
      14,
      { drafts: 2 },
      row(
        DOCS.dishwasher,
        "Sam Tenant",
        "Dishwasher leaking, asks for a visit Tuesday",
        5
      )
    ),
    owed(
      16,
      { preparation: "preparing", drafts: 0 },
      row(
        DOCS.permission,
        "School office",
        "Permission form for the field trip",
        8
      )
    ),
  ],
  people: [
    row(DOCS.photos, "Robin Friend", "Photos from the weekend", 9, {
      unread: true,
      attachment: true,
    }),
  ],
  deadlines: [
    {
      row: row(DOCS.insurance, "Example Insurance", "Your renewal", 8),
      obligationId: 21,
      action: "Policy renews Jan 4, $1,240.00",
      dueAt: "2027-01-04",
    },
  ],
  others: [shopSender],
  totals: { messages: 18, senders: 1 },
  notImportant: [sender(DOCS.news, "Example News", 7, 7)],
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

type Prepared = CoreApiPreparedReplies["replies"][number]
type Preparation = NonNullable<Prepared["preparation"]>

export const ROOF_TO = "dana@example.invalid"
export const ROOF_19TH = "Hi Dana,\n\nThe 19th works.\n\nThanks"

export const roofPreparation: Preparation = {
  preparedAt: at(7, 10),
  outOfDate: false,
  to: ROOF_TO,
  subject: "Re: Start the roof on the 12th or the 19th?",
  summary: [
    "Dana can start on the 12th if the deposit is in by Friday, otherwise the 19th.",
    "The price is unchanged at $8,400 and disposal is included.",
  ],
  ask: {
    text: "A start date, and the deposit if it is the 12th.",
    documentId: DOCS.roof,
  },
  deadline: { text: "by Friday", documentId: DOCS.roof },
  options: [
    {
      outcome: "Take the 12th",
      body: "Hi Dana,\n\nThe 12th works. I'll send the deposit by [[add day]].\n\nPlease confirm the crew's arrival time and that disposal is still included.\n\nThanks",
      gaps: ["add day"],
    },
    { outcome: "Take the 19th", body: ROOF_19TH, gaps: [] },
    {
      outcome: "Ask for more time",
      body: "Hi Dana,\n\nCan I tell you on Monday?\n\nThanks",
      gaps: [],
    },
  ],
  related: [
    {
      documentId: DOCS.quote,
      source: "gmail",
      title: "Quote for the roof",
      date: "2026-11-28",
      reason: "same_person",
      detail: "Dana Roofer",
    },
    {
      documentId: DOCS.letter,
      source: "gmail",
      title: "Insurance: roof condition letter",
      date: null,
      reason: "search_match",
      detail: "roof",
    },
    {
      documentId: DOCS.pdf,
      source: "files",
      title: "Roof-quote.pdf",
      date: null,
      reason: "same_reference",
      detail: "1042",
    },
  ],
  injectionSuspected: false,
}

export const preparedRoof: Prepared = {
  obligationId: 11,
  state: "ready",
  failure: null,
  preparation: roofPreparation,
}

export const roofThread: CoreApiMailThread = {
  kind: "mail",
  subject: "Start the roof on the 12th or the 19th?",
  account: PERSONAL,
  total: 6,
  messages: [
    {
      documentId: DOCS.quote,
      fromOwner: true,
      sender: { name: null, address: PERSONAL },
      to: [{ name: "Dana Roofer", address: ROOF_TO }],
      cc: [],
      date: at(4),
      text: "Is the price still the same?",
      textCut: false,
      unread: false,
      attachments: [],
      signals: [],
    },
    {
      documentId: DOCS.roof,
      fromOwner: false,
      sender: { name: "Dana Roofer", address: ROOF_TO },
      to: [{ name: null, address: PERSONAL }],
      cc: [],
      date: at(7),
      text: "Yes. <b>Start</b> on the 12th or the 19th? See https://roof.example.invalid/quote",
      textCut: true,
      unread: true,
      attachments: [
        {
          documentId: DOCS.pdf,
          name: "Roof-quote.pdf",
          mime: "application/pdf",
        },
        { documentId: null, name: "logo.png", mime: "image/png" },
      ],
      signals: [{ kind: "spf_fail" }],
    },
  ],
}

export const replyIntent = (body: string, to = ROOF_TO): Intent => ({
  kind: "email.reply",
  connector: "gmail",
  args: {
    messageId: "m-1",
    messageSha256: DOCS.roof,
    replyAll: false,
    to: [to],
    body,
  },
})

export const draftIntent = (body: string, to = ROOF_TO): Intent => ({
  kind: "email.draft",
  connector: "gmail",
  args: { to: [to], subject: "Re: the roof", body },
})

export const archiveIntent = (count: number): Intent => ({
  kind: "email.archive",
  connector: "gmail",
  args: { messageIds: Array.from({ length: count }, (_, n) => `m-${n}`) },
})
