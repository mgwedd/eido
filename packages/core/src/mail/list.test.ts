import type { DatabaseSync } from "node:sqlite"
import type { CoreApiMailList } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  MIRA,
  MIRA_CHAT,
  own,
  syncTexts,
  text,
  TOBIN,
  TOBIN_CHAT,
} from "../connectors/messages/messages.test-support"
import { ledgerFixture, sha } from "../ledger/ledger.test-support"
import { parseMailFilter } from "./filter"
import { mailList } from "./list"
import type { MailOwner } from "./list"
import {
  due,
  inboxRead,
  letters,
  ME,
  NOW,
  owed,
  OWNER,
  SECOND,
} from "./mail.test-support"
import type { Letter } from "./mail.test-support"
import { setSenderMark } from "./marks"

const ADA = "ada@example.invalid"
const CLEO = "cleo@example.invalid"
const NEWS = "news@shop.example.invalid"
const ZONE = "Europe/Zurich"

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(() => db.close())

const store = (...list: Letter[]): void => letters(db, entityId, list)

function list(query = "", owner: MailOwner = OWNER): CoreApiMailList {
  const parsed = parseMailFilter(new URLSearchParams(query), NOW, ZONE)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.fields))
  return mailList(db, parsed.filter, owner, NOW, ZONE).list
}

/** Which documents each group shows: the newest message of its rows. */
function groups(query = "", owner?: MailOwner): Record<string, string[]> {
  const found = list(query, owner)
  const names = new Map(
    db
      .prepare("SELECT sha256, source_ref FROM documents")
      .all()
      .map((row) => [String(row["sha256"]), String(row["source_ref"])])
  )
  const name = (id: string): string => names.get(id) ?? id
  const all = {
    needsReply: found.needsReply.map(({ row }) => name(row.documentId)),
    people: found.people.map((row) => name(row.documentId)),
    deadlines: found.deadlines.map(({ row }) => name(row.documentId)),
    others: found.others.map(({ newest }) => name(newest.documentId)),
    notImportant: found.notImportant.map(({ newest }) =>
      name(newest.documentId)
    ),
  }
  return Object.fromEntries(
    Object.entries(all).filter(([, rows]) => rows.length > 0)
  )
}

describe("the groups", () => {
  test("a thread goes to the first group that fits, and to no other", async () => {
    store(
      { id: "asked", from: ADA },
      { id: "person", from: CLEO },
      { id: "bill", from: NEWS, bulk: true },
      { id: "news", from: "digest@example.invalid", bulk: true },
      { id: "marked", from: "dov@example.invalid" }
    )
    await owed(db, entityId, "asked")
    // Each of these also has a deadline, which decides only for the bill.
    await due(db, entityId, "asked", "2030-03-05")
    await due(db, entityId, "person", "2030-03-06")
    await due(db, entityId, "bill", "2030-03-07")
    await setSenderMark(db, "Dov@example.invalid", true, NOW)

    expect(groups()).toEqual({
      needsReply: ["asked"],
      people: ["person"],
      deadlines: ["bill"],
      others: ["news"],
      notImportant: ["marked"],
    })
  })

  test("needs reply says what a row can do", async () => {
    store(
      {
        id: "a-1",
        from: ADA,
        thread: "t",
        day: "2030-01-02",
        name: "Ada Quill",
      },
      {
        id: "a-2",
        from: ADA,
        thread: "t",
        day: "2030-01-03",
        name: "Ada Quill",
      }
    )
    const first = await owed(db, entityId, "a-1")
    const second = await owed(db, entityId, "a-2")
    await due(db, entityId, "a-1", "2030-03-05")

    expect(list().needsReply).toEqual([
      {
        row: {
          kind: "mail",
          documentId: sha("a-2"),
          sender: { name: "Ada Quill", address: ADA },
          subject: "Hello",
          date: "2030-01-03T08:00:00.000Z",
          account: ME,
          messages: 2,
          unread: null,
          attachment: false,
        },
        obligationId: second,
        obligationIds: [second, first],
        deadline: "2030-03-05",
        preparation: "preparing",
        outOfDate: false,
        drafts: 0,
        copyOnly: null,
        live: null,
      },
    ])
  })

  test.each<[string, Partial<Letter>, MailOwner?]>([
    ["a newsletter", { bulk: true }],
    ["a role address", { from: "billing@example.invalid" }],
    ["mail to someone else", { to: ["list@example.invalid"] }],
    ["an excluded sender", {}, { ...OWNER, excludeSenders: ["^ada@"] }],
  ])("%s is not from a person", (_name, over, owner) => {
    store({ id: "one", from: ADA, ...over })
    expect(groups("", owner)).toEqual({ others: ["one"] })
  })

  test("a role address the owner has written to is a person", () => {
    store(
      { id: "one", from: "billing@example.invalid" },
      {
        id: "mine",
        from: ME,
        to: ["Billing@example.invalid"],
        day: "2028-01-01",
      }
    )
    expect(groups()).toEqual({ people: ["one"] })
  })

  test("a thread the owner answered last is not waiting under people", () => {
    store(
      { id: "q", from: ADA, thread: "t", day: "2030-02-20" },
      { id: "answer", from: ME, to: [ADA], thread: "t", day: "2030-02-21" }
    )
    // What came in is still shown, by its sender.
    expect(groups()).toEqual({ others: ["q"] })
  })

  test("people are newest first, mail and texts together", async () => {
    store(
      { id: "old", from: ADA, day: "2030-02-10" },
      { id: "new", from: CLEO, day: "2030-02-25" }
    )
    await syncTexts(db, entityId, [
      text("q", "2030-02-20T10:00:00Z", "\n Hi there\nyou"),
    ])
    const { people } = list()
    expect(people.map(({ date }) => date?.slice(0, 10))).toEqual([
      "2030-02-25",
      "2030-02-20",
      "2030-02-10",
    ])
    expect(people[1]).toMatchObject({
      kind: "text",
      chat: MIRA_CHAT,
      subject: "Hi there",
      sender: { address: MIRA },
      account: null,
      unread: null,
    })
    expect(people[0]).not.toHaveProperty("chat")
  })

  test("deadlines hold from 14 days ago to 60 days ahead, soonest first", async () => {
    const days = {
      before: "2030-02-14",
      first: "2030-02-15",
      last: "2030-04-30",
      after: "2030-05-01",
    }
    for (const [id, day] of Object.entries(days).reverse()) {
      store({ id, from: NEWS, bulk: true, day: "2029-01-01" })
      await due(db, entityId, id, day, `Do ${id}`)
    }
    const { deadlines } = list()
    expect(deadlines.map(({ action, dueAt }) => [action, dueAt])).toEqual([
      ["Do first", "2030-02-15"],
      ["Do last", "2030-04-30"],
    ])
  })

  test("a deadline in an attachment is shown on its mail, once per thread", async () => {
    store({ id: "bill", from: NEWS, bulk: true, file: "invoice.txt" })
    await due(db, entityId, "bill#0", "2030-03-09")
    await due(db, entityId, "bill", "2030-03-08", "Sign it")
    expect(
      list().deadlines.map(({ row, action }) => [row.documentId, action])
    ).toEqual([[sha("bill"), "Sign it"]])
  })

  test("others count messages by sender, not the owner's own", () => {
    store(
      { id: "n-1", from: NEWS, bulk: true, day: "2030-02-20", inbox: "unread" },
      { id: "n-2", from: NEWS, bulk: true, day: "2030-02-22", inbox: "read" },
      { id: "n-3", from: ME, to: [NEWS], thread: "t-n-2", day: "2030-02-23" },
      {
        id: "n-4",
        from: "News@Shop.example.invalid",
        bulk: true,
        inbox: "read",
      },
      { id: "s-1", from: "sale@example.invalid", bulk: true, day: "2030-02-21" }
    )
    inboxRead(db, ME, "gmail", "2030-02-22")
    const { others, totals } = list()
    expect(
      others.map((row) => [
        row.address,
        row.messages,
        row.unread,
        row.archivable,
        row.archive,
        row.newest.documentId,
      ])
    ).toEqual([
      [
        "News@Shop.example.invalid",
        3,
        1,
        3,
        {
          messages: 3,
          // SHA-256 of ["n-1","n-2","n-4"].
          idsHash:
            "13f68670dbc6622490162d551638826b71c47d11ef64bb8065f75678eba6cf3e",
        },
        sha("n-4"),
      ],
      // Its state was never read, so nothing is said of it.
      ["sale@example.invalid", 1, null, 0, null, sha("s-1")],
    ])
    expect(totals).toEqual({ messages: 4, senders: 2 })
  })

  test("mail that names no sender is listed as unknown", () => {
    store({ id: "bare", from: null })
    expect(list().others).toMatchObject([
      { address: "unknown", name: null, archivable: 0 },
    ])
  })
})

describe("the inbox", () => {
  test("mail known to have left the inbox is listed only when asked for", () => {
    store(
      { id: "here", from: ADA, inbox: "read" },
      { id: "gone", from: CLEO, day: "2030-02-27" },
      { id: "gone-news", from: NEWS, bulk: true },
      // Its mailbox was never read, so it is not known to have left.
      { id: "other-box", from: NEWS, bulk: true, mailbox: SECOND }
    )
    inboxRead(db)
    expect(groups()).toEqual({ people: ["here"], others: ["other-box"] })
    expect(groups("from=2030-02-01")).toEqual({
      people: ["here", "gone"],
      others: [expect.stringMatching(/^gone-news$|^other-box$/)],
    })
  })

  test("mail from before the state covers is not known to have left", () => {
    store({ id: "early", from: ADA, day: "2030-02-10" })
    inboxRead(db, ME, "gmail", "2030-02-20")
    expect(list().people).toMatchObject([
      { documentId: sha("early"), unread: null },
    ])
  })

  test("mail stored after the last read is not known to have left", () => {
    store({ id: "new", from: ADA }, { id: "news", from: NEWS, bulk: true })
    inboxRead(db, ME, "gmail", "2029-01-01", "2020-01-01T00:00:00.000Z")
    expect(groups()).toEqual({ people: ["new"], others: ["news"] })
    expect(list().people).toMatchObject([{ unread: null }])
  })

  test("a thread is unread when any received mail is, and read only when that is known", () => {
    store(
      { id: "a-1", from: ADA, thread: "a", day: "2030-02-20", inbox: "unread" },
      { id: "a-2", from: ADA, thread: "a", day: "2030-02-21", inbox: "read" },
      { id: "c-1", from: CLEO, inbox: "read" }
    )
    expect(
      list().people.map(({ sender, unread }) => [sender.address, unread])
    ).toEqual([
      [CLEO, false],
      [ADA, true],
    ])
  })

  test("accounts say where the unread state is known", () => {
    store(
      { id: "g", from: ADA },
      { id: "p", from: ADA, source: "proton", mailbox: SECOND }
    )
    inboxRead(db, SECOND, "proton")
    expect(list("q=nothing").accounts).toEqual([
      { id: ME, label: ME, source: "gmail", unreadKnown: false },
      { id: SECOND, label: SECOND, source: "proton", unreadKnown: true },
    ])
  })
})

describe("the time covered", () => {
  test("without a filter the last 30 days, and with a search every age", () => {
    store(
      { id: "in", from: ADA, day: "2030-01-30" },
      { id: "out", from: CLEO, day: "2030-01-29" }
    )
    expect(groups()).toEqual({ people: ["in"] })
    expect(list().since).toBe("2030-01-30")
    expect(groups("q=lorem")).toEqual({ people: ["in", "out"] })
    expect(list("q=lorem").since).toBeNull()
  })

  test("both days of a range are included, in the owner's time zone", async () => {
    await syncTexts(db, entityId, [
      // 23:30 on the 9th, 00:30 on the 10th, 23:30 on the 11th and 00:30 on the 12th in Zurich.
      text("a", "2029-02-09T22:30:00Z", "before"),
      text("b", "2029-02-09T23:30:00Z", "first", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      }),
      text("c", "2029-02-11T22:30:00Z", "last"),
      text("d", "2029-02-11T23:30:00Z", "after", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      }),
    ])
    const days = (query: string): number => list(query).people.length
    expect(days("from=2029-02-10&to=2029-02-11")).toBe(2)
    expect(days("from=2029-02-10&to=2029-02-10")).toBe(1)
    expect(days("to=2029-02-08")).toBe(0)
    expect(days("from=2029-02-12")).toBe(1)
    expect(days("from=2029-02-13")).toBe(0)
  })

  test("says so when more match than the newest 500", () => {
    store(
      ...Array.from({ length: 501 }, (_, index) => ({
        id: `n-${String(index)}`,
        from: NEWS,
        bulk: true,
        day: index === 0 ? "2030-02-01" : "2030-02-02",
      }))
    )
    expect(list()).toMatchObject({
      truncated: true,
      totals: { messages: 500, senders: 1 },
    })
    expect(list("from=2030-02-02").truncated).toBe(false)
  })
})

describe("a search", () => {
  beforeEach(async () => {
    store(
      { id: "subject", from: ADA, subject: "Boiler repair", day: "2024-05-01" },
      {
        id: "body",
        from: ADA,
        body: "The boiler is broken.",
        day: "2025-05-01",
      },
      { id: "sender", from: "boiler@example.invalid", day: "2026-05-01" },
      { id: "name", from: CLEO, name: "Bob Boiler", day: "2027-05-01" },
      { id: "file", from: CLEO, file: "boiler-manual.txt", day: "2028-05-01" },
      { id: "neither", from: CLEO, body: "Boilerplate.", day: "2028-05-02" }
    )
    await syncTexts(db, entityId, [
      text("t-body", "2023-01-01T10:00:00Z", "Boiler again?"),
      text("t-file", "2022-01-01T10:00:00Z", "Look", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
        attachments: [{ name: "boiler.jpg", mime: "image/jpeg" }],
      }),
    ])
  })

  test("finds mail and texts of any age by subject, body, sender or attachment name", () => {
    const { people, others } = list("q=BOILER")
    expect(
      [
        ...people.map(({ documentId, date }) => [
          documentId,
          date?.slice(0, 4),
        ]),
        ...others.map(({ newest }) => [
          newest.documentId,
          newest.date?.slice(0, 4),
        ]),
      ].map(([, year]) => year)
    ).toEqual(["2028", "2027", "2026", "2025", "2024", "2023", "2022"])
  })

  test("needs every word, wherever each is", () => {
    expect(groups("q=boiler%20broken")).toEqual({ people: ["body"] })
    // One word is the sender's name and the other the subject.
    expect(groups("q=bob%20hello")).toEqual({ people: ["name"] })
    expect(groups("q=bob%20broken")).toEqual({})
  })

  test.each(['"', "* OR", "boiler AND NOT ada", "title:x", "%"])(
    "takes %s as words, never as a query",
    (q) => {
      expect(() => list(`q=${encodeURIComponent(q)}`)).not.toThrow()
      expect(groups(`q=${encodeURIComponent('"*"')}`)).toEqual({})
    }
  )
})

describe("filters", () => {
  test("a person is anyone on the mail or in the conversation, by name, address or number", async () => {
    store(
      { id: "from-ada", from: ADA, name: "Ada Quill", day: "2020-01-01" },
      { id: "to-ada", from: ME, to: [ADA], day: "2020-01-02" },
      { id: "cleo", from: CLEO, name: "Cleo Varn" }
    )
    await syncTexts(db, entityId, [own("mine", "2020-01-03T10:00:00Z", "Hi")])
    expect(groups("person=quill")).toEqual({ people: ["from-ada"] })
    expect(groups("person=ADA@example.invalid")).toEqual({
      people: ["from-ada"],
      others: ["to-ada"],
    })
    expect(list("person=ada@example.invalid").others).toMatchObject([
      { own: true, address: ME },
    ])
    expect(
      list(`person=${encodeURIComponent("(555) 555-0199")}`).others
    ).toEqual([])
    expect(
      list(`person=${encodeURIComponent("(555) 555-0123")}`).others
    ).toMatchObject([{ kind: "text", address: MIRA }])
    expect(groups("person=%3F")).toEqual({})
  })

  test("a filter holds for needs reply and deadlines too", async () => {
    store(
      { id: "ask", from: ADA, day: "2029-01-01", inbox: "unread" },
      { id: "bill", from: NEWS, bulk: true, day: "2029-01-02", inbox: "read" }
    )
    await owed(db, entityId, "ask")
    await due(db, entityId, "bill", "2030-03-02")
    expect(groups()).toEqual({ needsReply: ["ask"], deadlines: ["bill"] })
    expect(groups("unread=1")).toEqual({ needsReply: ["ask"] })
    expect(groups("to=2029-01-01")).toEqual({ needsReply: ["ask"] })
    expect(groups("from=2029-01-02")).toEqual({ deadlines: ["bill"] })
  })

  // Each message passes every filter but the one it is named for.
  const NO_FILE = {
    from: ADA,
    name: "Ada Quill",
    subject: "Boiler",
    day: "2028-06-15",
    mailbox: SECOND,
    inbox: "unread",
  } satisfies Partial<Letter>
  const MATCH = { ...NO_FILE, file: "plan.txt" }
  const FILTERS = {
    q: "boiler",
    person: "quill",
    from: "2028-06-10",
    to: "2028-06-20",
    account: SECOND,
    unread: "1",
    attachment: "1",
  }
  const misses: Record<keyof typeof FILTERS, Letter> = {
    q: { id: "no-q", ...MATCH, subject: "Garden" },
    person: { id: "no-person", ...MATCH, from: CLEO, name: "Cleo Varn" },
    from: { id: "no-from", ...MATCH, day: "2028-06-09" },
    to: { id: "no-to", ...MATCH, day: "2028-06-21" },
    account: { id: "no-account", ...MATCH, mailbox: ME },
    unread: { id: "no-unread", ...MATCH, inbox: "read" },
    attachment: { id: "no-attachment", ...NO_FILE },
  }

  test("every filter combines with every other", () => {
    store({ id: "all", ...MATCH }, ...Object.values(misses))
    const names = Object.keys(FILTERS)
    const query = (keys: string[]): string =>
      new URLSearchParams(
        Object.entries(FILTERS).filter(([key]) => keys.includes(key))
      ).toString()
    expect(groups(query(names))).toEqual({ people: ["all"] })
    for (const [name, { id }] of Object.entries(misses)) {
      const rest = names.filter((key) => key !== name)
      expect([...(groups(query(rest)).people ?? [])].sort()).toEqual([
        "all",
        id,
      ])
    }
  })

  test("texts combine with words, a person, days and attachments", async () => {
    const photo = [{ name: "a.jpg", mime: "image/jpeg" }]
    store({
      id: "mail",
      from: ADA,
      body: "boiler",
      day: "2028-06-15",
      file: "x",
    })
    await syncTexts(db, entityId, [
      text("one", "2028-06-15T10:00:00Z", "boiler", { attachments: photo }),
      text("two", "2028-06-15T11:00:00Z", "boiler", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      }),
    ])
    const chats = (query: string) =>
      list(query).people.map(({ sender }) => sender.address)
    expect(chats("q=boiler&texts=1")).toEqual([TOBIN, MIRA])
    expect(chats("q=boiler&texts=1&attachment=1")).toEqual([MIRA])
    expect(chats("q=boiler&texts=1&person=tobin")).toEqual([TOBIN])
    expect(chats("texts=1&from=2028-06-16")).toEqual([])
    // A text is in no mailbox and has no unread state.
    expect(chats(`q=boiler&texts=1&account=${ME}`)).toEqual([])
    expect(chats("q=boiler&texts=1&unread=1")).toEqual([])
  })

  test("says which filters there is anything for", async () => {
    expect(list()).toMatchObject({ hasTexts: false, hasAttachments: false })
    await syncTexts(db, entityId, [text("t", "2030-02-20T10:00:00Z", "Hi")])
    expect(list()).toMatchObject({ hasTexts: true, hasAttachments: false })
    store({ id: "m", from: ADA, file: "x.txt" })
    expect(list()).toMatchObject({ hasAttachments: true })
  })

  test("a conversation row counts both sides and names the other one", async () => {
    await syncTexts(db, entityId, [
      text("1", "2030-02-20T10:00:00Z", "Hi"),
      own("2", "2030-02-20T11:00:00Z", "Hello"),
    ])
    expect(list("texts=1").others).toMatchObject([
      { kind: "text", address: MIRA, own: false, messages: 2, unread: null },
    ])
    await syncTexts(
      db,
      entityId,
      [text("3", "2030-02-20T12:00:00Z", "Bye")],
      [MIRA_CHAT]
    )
    expect(list().people).toMatchObject([{ messages: 3, subject: "Bye" }])
  })
})

describe("parseMailFilter", () => {
  test.each([
    ["from", "2030-02-30"],
    ["to", "yesterday"],
    ["unread", "yes"],
    ["texts", "0"],
    ["attachment", "true"],
    ["q", "x".repeat(201)],
    ["person", "x".repeat(321)],
  ])("refuses %s=%s", (name, value) => {
    const parsed = parseMailFilter(
      new URLSearchParams({ [name]: value }),
      NOW,
      ZONE
    )
    expect(parsed.ok ? [] : parsed.fields.map(({ field }) => field)).toEqual([
      name,
    ])
  })
})
