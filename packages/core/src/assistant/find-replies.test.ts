import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { recordSentMail, recordSentSenders } from "../connectors/mail/sent"
import { openIndex } from "../index/schema"
import { sha } from "../ledger/ledger.test-support"
import {
  ADA,
  EVE,
  OWNER,
  SINCE,
  mid,
  sendersOf,
  sentLetter,
  store,
  wanted,
} from "./find-replies.test-support"
import type { Letter } from "./find-replies.test-support"
import { bareSubject, findReplies } from "./find-replies"
import type { RepliesWanted } from "./find-replies"

let db: DatabaseSync

beforeEach(() => {
  db = openIndex(":memory:")
})

/** The ids of the replies found, and whether something else may be an answer. */
function find(over: Partial<RepliesWanted> = {}): {
  ids: string[]
  maybe: boolean
} {
  const [found] = findReplies(db, [wanted(over)], sendersOf(db))
  return {
    ids: found?.replies.map((reply) => reply.sourceRef) ?? [],
    maybe: found?.maybe ?? false,
  }
}

const reply = (over: Partial<Letter> = {}): Letter => ({
  id: "reply",
  answers: ["sent"],
  thread: "thread",
  ...over,
})

describe("a reply to an email sent through Gmail", () => {
  test("names the sent message, comes from an approved address, and names what an answer would", () => {
    store(db, [sentLetter(), reply({ from: " Ada@Example.org " })])
    expect(findReplies(db, [wanted()], sendersOf(db))).toEqual([
      {
        replies: [{ sha256: sha("reply"), sourceRef: "reply" }],
        maybe: false,
        thread: {
          messageId: mid("reply"),
          references: [mid("sent")],
          threadId: "thread",
        },
      },
    ])
  })

  test("counts with only one of the two headers, however the ids are written", () => {
    store(db, [
      sentLetter(),
      reply({ id: "to-only", answers: [], inReplyTo: `${mid("sent")} (Ada)` }),
      reply({
        id: "glued",
        after: 30,
        answers: [],
        inReplyTo: `${mid("other")}${mid("sent")}`,
      }),
      reply({ id: "deep", after: 10, answers: ["sent", "other"] }),
    ])
    expect(find()).toEqual({
      ids: ["to-only", "glued", "deep"],
      maybe: false,
    })
  })

  test("lists the newest first", () => {
    store(db, [
      sentLetter(),
      reply({ id: "b", after: 20 }),
      reply({ id: "c", after: 30 }),
      reply({ id: "a", after: 10 }),
    ])
    expect(find().ids).toEqual(["c", "b", "a"])
  })

  test("counts one to the assistant's later answer in the conversation", () => {
    store(db, [
      sentLetter(),
      sentLetter({ id: "sent-2", after: 120, answers: ["sent"] }),
      reply({ after: 180, answers: ["sent-2"] }),
    ])
    expect(find({ sent: ["sent", "sent-2"] })).toEqual({
      ids: ["reply"],
      maybe: false,
    })
  })

  test("is not known until the sent message is indexed", () => {
    store(db, [reply()])
    expect(find()).toEqual({ ids: [], maybe: false })
  })

  test("may be dated a few minutes before the email, not more", () => {
    store(db, [
      sentLetter(),
      reply({ id: "skewed", after: -4 }),
      reply({ id: "earlier", after: -6 }),
    ])
    expect(find()).toEqual({ ids: ["skewed"], maybe: false })
  })
})

describe("a reply to an email sent through Proton Mail", () => {
  const proton = (over: Partial<Letter> = {}): Letter =>
    reply({ source: "proton", ...over })
  const job = { connector: "proton-mail" }

  test.each([mid("sent"), "sent@mail.example.org"])(
    "is matched by the Message-ID %s, before the sent copy is indexed",
    (id) => {
      store(db, [proton()])
      expect(find({ ...job, sent: [id] })).toEqual({
        ids: [mid("reply")],
        maybe: false,
      })
    }
  )

  test("is not looked for in the mail of another connector", () => {
    store(db, [sentLetter({ source: "proton" }), reply({ source: "gmail" })])
    expect(find({ ...job, sent: [mid("sent")] })).toEqual({
      ids: [],
      maybe: false,
    })
    expect(find({ connector: "elsewhere" })).toEqual({
      ids: [],
      maybe: false,
    })
  })
})

describe("mail that names the sent message but is not a reply", () => {
  test.each<[string, Partial<Letter>]>([
    ["is from someone the owner did not approve", { from: EVE }],
    ["names two senders", { from: [ADA, EVE] }],
    ["names no sender", { from: [] }],
    ["has no check that shows its sender's domain", { vouched: false }],
    ["was stored before senders were checked", { vouched: null }],
    ["failed SPF", { signals: ["spf_fail"] }],
    ["failed DKIM", { signals: ["dkim_fail"] }],
    ["failed DMARC", { signals: ["dmarc_fail"] }],
    [
      "shows another address as its name",
      { signals: ["link_mismatch", "display_name_address"] },
    ],
    ["has a lookalike domain", { signals: ["lookalike_domain"] }],
    ["has a punycode domain", { signals: ["punycode_domain"] }],
    ["mixes scripts in its domain", { signals: ["mixed_script_domain"] }],
    ["has a date nobody can read", { date: "someday" }],
  ])("it %s: only that there is some is said", (_, over) => {
    store(db, [sentLetter(), reply(over)])
    expect(find()).toEqual({ ids: [], maybe: true })
  })

  test("a link that shows another address does not make the sender doubtful", () => {
    store(db, [
      sentLetter(),
      reply({ signals: ["link_mismatch", "reply_to_domain"] }),
    ])
    expect(find()).toEqual({ ids: ["reply"], maybe: false })
  })

  test("the owner's own mail says nothing, from the account or an alias", () => {
    store(db, [
      sentLetter(),
      reply({ id: "own", from: OWNER }),
      reply({ id: "alias", from: "Alias@example.com" }),
    ])
    recordSentSenders(db, "gmail", [
      { addresses: [{ role: "from", address: "alias@example.com" }] },
    ])
    expect(find({ people: [ADA, OWNER, "alias@example.com"] })).toEqual({
      ids: [],
      maybe: false,
    })
  })

  test("mail that reached another account of the owner's says nothing", () => {
    store(db, [sentLetter(), reply({ mailbox: "second@example.com" })])
    expect(find()).toEqual({ ids: [], maybe: false })
  })

  test("mail that is no longer in the index says nothing", () => {
    store(
      db,
      [sentLetter(), reply()],
      [{ source: "gmail", sourceRef: "reply", sha256: null }]
    )
    expect(find()).toEqual({ ids: [], maybe: false })
  })
})

describe("mail that may be an answer but does not name the sent message", () => {
  test("is said to be there when it is in the same Gmail thread", () => {
    store(db, [sentLetter(), reply({ from: EVE, answers: [], subject: "x" })])
    expect(find()).toEqual({ ids: [], maybe: true })
  })

  test("is said to be there when an approved person writes with the same subject", () => {
    store(db, [
      sentLetter(),
      reply({ answers: [], thread: "new", subject: "AW: Re[2]: GARDEN  plan" }),
    ])
    expect(find()).toEqual({ ids: [], maybe: true })
  })

  test.each<[string, Partial<Letter>]>([
    ["is about something else", { subject: "Lunch" }],
    ["has the same subject but another sender", { from: EVE }],
    ["came before the email", { after: -60 }],
  ])("is not mentioned when it %s", (_, over) => {
    store(db, [sentLetter(), reply({ answers: [], thread: "new", ...over })])
    expect(find()).toEqual({ ids: [], maybe: false })
  })

  test("is not mentioned for having no subject, like the email", () => {
    store(db, [
      sentLetter({ subject: "" }),
      reply({ answers: [], thread: "new", subject: "Re:" }),
    ])
    expect(find()).toEqual({ ids: [], maybe: false })
  })
})

describe("copies of one reply", () => {
  test("count once, as the copy that came first", () => {
    store(db, [
      sentLetter(),
      reply({ id: "first", messageId: mid("same") }),
      reply({ id: "second", messageId: mid("same"), after: 61 }),
    ])
    expect(find()).toEqual({ ids: ["first"], maybe: false })
  })

  test("do not count as something else when a copy fails a check", () => {
    store(db, [
      sentLetter(),
      reply({ id: "direct", messageId: mid("same") }),
      reply({
        id: "through-a-list",
        messageId: mid("same"),
        signals: ["dkim_fail"],
      }),
    ])
    expect(find()).toEqual({ ids: ["direct"], maybe: false })
  })

  test("a mail that borrows the id of a reply is not a copy of it", () => {
    store(db, [
      sentLetter(),
      reply({ id: "real", messageId: mid("same") }),
      reply({ id: "borrowed", messageId: mid("same"), from: EVE }),
    ])
    expect(find()).toEqual({ ids: ["real"], maybe: true })
  })

  test("two replies without a Message-ID are two", () => {
    store(db, [
      sentLetter(),
      reply({ id: "a", messageId: null, after: 10 }),
      reply({ id: "b", messageId: null, after: 20 }),
    ])
    expect(find().ids).toEqual(["b", "a"])
  })
})

describe("several conversations", () => {
  test("each gets its own replies, from its own start", () => {
    store(db, [
      sentLetter(),
      sentLetter({
        id: "sent-b",
        after: 200,
        subject: "Shed roof",
        thread: "b",
      }),
      reply(),
      reply({ id: "reply-b", answers: ["sent-b"], thread: "b", after: 210 }),
      reply({ id: "old-b", answers: ["sent-b"], thread: "b", after: 100 }),
    ])
    const found = findReplies(
      db,
      [
        wanted(),
        wanted({ sent: ["sent-b"], since: "2030-03-01T12:20:00.000Z" }),
        wanted({ since: "not a date at all" }),
      ],
      sendersOf(db)
    )
    expect(
      found.map(({ replies }) => replies.map(({ sourceRef }) => sourceRef))
    ).toEqual([["reply"], ["reply-b"], []])
  })
})

test("mail is read by its date, not by reading every message", () => {
  const senders = sendersOf(db)
  const prepare = vi.spyOn(db, "prepare")
  findReplies(db, [wanted()], senders)
  const statements = [...new Set(prepare.mock.calls.map(([sql]) => sql))]
  prepare.mockRestore()
  const steps = statements.flatMap((sql) =>
    db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => String(row["detail"]))
  )
  expect(steps).toContain(
    "SEARCH t USING INDEX document_text_by_date (occurred_at>?)"
  )
  expect(steps.filter((step) => step.startsWith("SCAN"))).toEqual([])
})

test("bareSubject drops reply and forward prefixes in several languages", () => {
  expect(bareSubject(" Re: FW: Antw: RES[12]: The  Plan: now ")).toBe(
    "the plan: now"
  )
  expect(bareSubject("Regarding: the plan")).toBe("regarding: the plan")
})

test("the start of the conversation is the job's, not the sent mail's date", () => {
  store(db, [sentLetter({ after: -600 }), reply({ after: -300 })])
  expect(find({ since: SINCE }).ids).toEqual([])
})

describe("the thread an answer goes on with", () => {
  const threadOf = (over: Partial<RepliesWanted> = {}) =>
    findReplies(db, [wanted(over)], sendersOf(db))[0]?.thread

  test("is the email's own while nobody replied", () => {
    store(db, [sentLetter()])
    expect(threadOf()).toEqual({ messageId: mid("sent"), threadId: "thread" })
  })

  test("is not known for a Gmail email that was not read back yet", () => {
    expect(threadOf()).toBeUndefined()
  })

  test("is the email's own for Proton Mail, which says the Message-ID when it sends", () => {
    expect(threadOf({ connector: "proton-mail", sent: [mid("sent")] })).toEqual(
      { messageId: mid("sent") }
    )
  })

  test("never takes a mail that only borrows the email's Message-ID for the email", () => {
    store(db, [
      sentLetter({ source: "proton" }),
      sentLetter({
        id: "borrowed",
        source: "proton",
        from: EVE,
        messageId: mid("sent"),
        subject: "Lunch",
        answers: ["elsewhere"],
      }),
      reply({
        id: "lunch",
        source: "proton",
        from: EVE,
        answers: [],
        subject: "Lunch",
      }),
    ])
    recordSentMail(db, [sha("sent")])
    const job = { connector: "proton-mail", sent: [mid("sent")] }
    expect(threadOf(job)).toEqual({ messageId: mid("sent") })
    expect(find(job).maybe).toBe(false)
  })

  test("leaves out ids that could not stand in a header, and keeps the latest", () => {
    store(db, [
      sentLetter(),
      reply({
        answers: [
          "sent",
          ...Array.from({ length: 25 }, (_, i) => `r${String(i)}`),
        ],
      }),
      reply({
        id: "odd",
        after: 90,
        messageId: `<${"x".repeat(1000)}@example.org>`,
      }),
    ])
    // The newest has no usable id, so an answer names the email itself.
    expect(threadOf()).toEqual({ messageId: mid("sent"), threadId: "thread" })
    db = openIndex(":memory:")
    store(db, [
      sentLetter(),
      reply({
        answers: [
          "sent",
          ...Array.from({ length: 25 }, (_, i) => `r${String(i)}`),
        ],
      }),
    ])
    expect(threadOf()?.references).toEqual(
      Array.from({ length: 20 }, (_, i) => mid(`r${String(i + 5)}`))
    )
  })
})
