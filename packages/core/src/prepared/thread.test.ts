import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { sharedRef } from "../connectors/mail/source-ref"
import { sha } from "../context/context.test-support"
import type { ContextPack } from "../context/pack-store"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"
import { referableMessages } from "../propose/prompt"
import { NOW, owe } from "./prepared.test-support"
import { owedThreads, replyTarget, threadMails } from "./thread"

let db: DatabaseSync
let entityId: string
beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(() => {
  db.close()
})

describe("owedThreads", () => {
  test("lists only open owed replies, newest mail first", async () => {
    const older = await owe(db, {
      thread: "older",
      entityId,
      mails: [{ body: "a", date: "2030-02-01T00:00:00.000Z" }],
    })
    const newer = await owe(db, {
      thread: "newer",
      entityId,
      mails: [{ body: "b", date: "2030-02-20T00:00:00.000Z" }],
    })
    for (const [thread, over] of [
      ["answered", { status: "done" }],
      ["dismissed", { status: "dismissed" }],
      ["waiting", { direction: "waiting" }],
    ] as const)
      await owe(db, { thread, entityId, mails: [{ body: thread }], ...over })
    expect(owedThreads(db, NOW).map((t) => t.obligationIds)).toEqual([
      [newer],
      [older],
    ])
  })

  test("puts a thread with a due date in the next week first", async () => {
    const due = async (thread: string, dueAt: string): Promise<number> => {
      const id = await owe(db, {
        thread,
        entityId,
        mails: [{ body: thread, date: "2030-02-01T00:00:00.000Z" }],
      })
      await insertObligation(db, {
        entityId,
        action: "Pay",
        status: "open",
        docId: sha(`${thread}-1`),
        span: { start: 0, end: 1 },
        dueAt,
      })
      return id
    }
    const newest = await owe(db, {
      thread: "newest",
      entityId,
      mails: [{ body: "x", date: "2030-02-28T00:00:00.000Z" }],
    })
    const soon = await due("soon", "2030-03-05")
    const later = await due("later", "2030-06-01")
    expect(owedThreads(db, NOW).flatMap((t) => t.obligationIds)).toEqual([
      soon,
      newest,
      later,
    ])
  })

  test("joins the rows on one thread and skips a document with no thread", async () => {
    const first = await owe(db, {
      thread: "t",
      entityId,
      mails: [{ body: "a" }, { body: "b" }],
    })
    const row = (docId: string, id: string): Promise<number> =>
      insertObligation(db, {
        entityId,
        action: "Reply",
        status: "open",
        docId,
        span: { start: 0, end: 1 },
        direction: "owed",
        threadId: id,
        anchorMessageId: id,
      })
    const older = await row(sha("t-1"), "k2")
    const [loose = ""] = addDocs(db, [testDoc("loose", { entityId })])
    await row(loose, "k3")
    expect(owedThreads(db, NOW)).toMatchObject([
      { obligationIds: [first, older], anchorSha256: sha("t-2") },
    ])
  })
})

describe("replyTarget", () => {
  const target = (anchor: string) => {
    const [thread] = owedThreads(db, NOW)
    if (thread === undefined) throw new Error("no owed thread")
    return replyTarget(threadMails(db, thread.key), sha(anchor))
  }

  test("is the sender of the mail that is owed a reply, on their newest mail", async () => {
    await owe(db, {
      thread: "t",
      entityId,
      anchor: 0,
      mails: [
        { body: "first", subject: "Lease" },
        { body: "second", subject: "RE: Lease" },
        { body: "third", from: "Dov Pellam" },
      ],
    })
    expect(target("t-1")).toEqual({
      to: "cleo.varn@example.invalid",
      subject: "RE: Lease",
      inReplyToMessageId: "t-2",
      sha256: sha("t-2"),
    })
    expect(target("t-3")).toMatchObject({
      to: "dov.pellam@example.invalid",
      subject: "Re: Lease renewal",
    })
    expect(target("elsewhere")).toBeUndefined()
  })

  test("names a mail by its Message-ID, also when another mail has the same", () => {
    const messageId = "<shared@example.invalid>"
    const [first = "", second = ""] = [sha("s-1"), sha("s-2")]
    const document = (
      sha256: string,
      sourceRef: string,
      from: string,
      occurredAt: string
    ) => ({
      ...testDoc(from, { entityId }),
      sha256,
      sourceRef,
      source: "proton",
      body: `From ${from}`,
      occurredAt,
      headers: { messageId, threadId: "s" },
      addresses: [{ role: "from" as const, address: from }],
    })
    addDocs(db, [
      document(first, messageId, "eve@evil.example.org", "2030-02-01"),
      document(
        second,
        sharedRef(messageId, second),
        "rowan@hill.example",
        "2030-02-02"
      ),
    ])
    const mails = threadMails(db, { source: "proton", entityId, threadId: "s" })
    expect(mails.map(({ sha256, body }) => [sha256, body])).toEqual([
      [first, "From eve@evil.example.org"],
      [second, "From rowan@hill.example"],
    ])
    expect(replyTarget(mails, second)).toMatchObject({
      to: "rowan@hill.example",
      inReplyToMessageId: messageId,
      sha256: second,
    })
    expect(
      referableMessages(db, {
        members: [first, second].map((sha256, at) => ({
          tag: `[M${String(at + 1)}]`,
          sha256,
        })),
      } as ContextPack)
    ).toEqual([
      { tag: "[M1]", messageId, messageSha256: first },
      { tag: "[M2]", messageId, messageSha256: second, shared: true },
    ])
  })
})
