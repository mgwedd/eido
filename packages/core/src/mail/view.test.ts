import type { DatabaseSync } from "node:sqlite"
import type { CoreApiMailThread } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  MIRA,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import {
  addDocs,
  ledgerFixture,
  sha,
  testDoc,
} from "../ledger/ledger.test-support"
import { inboxRead, letters, ME } from "./mail.test-support"
import type { Letter } from "./mail.test-support"
import { mailThread } from "./view"

const ADA = "ada@example.invalid"

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(() => db.close())

const store = (...list: Letter[]): void => letters(db, entityId, list)
function open(doc: string): CoreApiMailThread {
  const thread = mailThread(db, doc, [ME])
  if (thread === undefined) throw new Error("no thread")
  return thread
}
const textId = (guid: string): string =>
  String(
    db
      .prepare("SELECT sha256 FROM documents WHERE source_ref LIKE ?")
      .get(`%${guid}%`)?.["sha256"]
  )

describe("a mail thread", () => {
  test("is read oldest first, with who wrote each mail and what came with it", () => {
    store(
      {
        id: "a",
        from: ADA,
        name: "Ada Quill",
        thread: "t",
        day: "2030-01-02",
        subject: "Plan",
        body: "The plan.",
        file: "plan.txt",
        inbox: "unread",
      },
      {
        id: "b",
        from: "Me@example.invalid",
        to: [ADA],
        thread: "t",
        day: "2030-01-03",
        subject: "Re: Plan",
        body: "Thanks.",
      },
      { id: "c", from: ADA, thread: "another" }
    )
    inboxRead(db)
    const thread = open(sha("b"))
    expect(thread).toEqual({
      kind: "mail",
      subject: "Re: Plan",
      account: ME,
      total: 2,
      messages: [
        {
          documentId: sha("a"),
          fromOwner: false,
          sender: { name: "Ada Quill", address: ADA },
          to: [{ name: null, address: ME }],
          cc: [],
          date: "2030-01-02T08:00:00.000Z",
          text: "The plan.",
          textCut: false,
          unread: true,
          attachments: [
            { documentId: sha("a#0"), name: "plan.txt", mime: "text/plain" },
          ],
          signals: [],
        },
        {
          documentId: sha("b"),
          fromOwner: true,
          sender: { name: null, address: "Me@example.invalid" },
          to: [{ name: null, address: ADA }],
          cc: [],
          date: "2030-01-03T08:00:00.000Z",
          text: "Thanks.",
          textCut: false,
          // Never in the inbox, so its state is not known.
          unread: null,
          attachments: [],
          signals: [],
        },
      ],
    })
    // An attachment opens the thread of its mail.
    expect(open(sha("a#0"))).toEqual(thread)
  })

  test("keeps the newest 100 messages and counts them all", () => {
    store(
      { id: "oldest", from: ADA, thread: "t", day: "2020-01-01" },
      ...Array.from({ length: 100 }, (_, index) => ({
        id: `m-${String(index)}`,
        from: ADA,
        thread: "t",
        day: "2030-01-01",
      }))
    )
    const { total, messages } = open(sha("oldest"))
    expect(total).toBe(101)
    expect(messages).toHaveLength(100)
    expect(messages.map(({ documentId }) => documentId)).not.toContain(
      sha("oldest")
    )
  })

  test("a long mail is cut, and says so", () => {
    store({ id: "long", from: ADA, body: "x".repeat(50_001) })
    const [message] = open(sha("long")).messages
    expect(message?.text).toBe("x".repeat(50_000))
    expect(message?.textCut).toBe(true)
  })

  test("mail that states no thread is read alone, with its signals", () => {
    addDocs(db, [
      testDoc("one", {
        entityId,
        source: "gmail",
        mime: "message/rfc822",
        mailSignals: [{ kind: "spf_fail", detail: "fail" }],
      }),
      testDoc("two", { entityId, source: "gmail", mime: "message/rfc822" }),
    ])
    expect(open(sha("one"))).toMatchObject({
      total: 1,
      messages: [{ documentId: sha("one"), signals: [{ kind: "spf_fail" }] }],
    })
  })
})

test("a conversation names the attachments of its texts, which cannot be opened", async () => {
  await syncTexts(db, entityId, [
    text("one", "2030-01-01T10:00:00Z", "Look", {
      attachments: [{ name: "a.jpg", mime: "image/jpeg" }],
    }),
    own("two", "2030-01-01T11:00:00Z", "Nice"),
  ])
  expect(open(textId("one"))).toMatchObject({
    kind: "text",
    subject: null,
    account: null,
    total: 2,
    messages: [
      {
        text: "Look",
        fromOwner: false,
        sender: { name: null, address: MIRA },
        attachments: [{ documentId: null, name: "a.jpg", mime: "image/jpeg" }],
      },
      {
        text: "Nice",
        fromOwner: true,
        sender: { name: null, address: null },
        attachments: [],
      },
    ],
  })
})

test("a document that is no message has no thread", () => {
  addDocs(db, [
    testDoc("scan", { entityId, source: "drive", mime: "application/pdf" }),
  ])
  expect(mailThread(db, sha("scan"), [ME])).toBeUndefined()
  expect(mailThread(db, sha("missing"), [ME])).toBeUndefined()
})
