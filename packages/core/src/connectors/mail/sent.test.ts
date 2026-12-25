import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { ingestBatch } from "../../index/ingest"
import type { IndexedDocument } from "../../index/ingest"
import { ledgerFixture, testDoc } from "../../ledger/ledger.test-support"
import type { LedgerFixture } from "../../ledger/ledger.test-support"
import { listObligations } from "../../ledger/store"
import { syncReplyObligations } from "../../obligations/replies"
import { createProfileStore } from "../../profile/store"
import { createGmailClient } from "../gmail/client"
import { resolveGmailConfig } from "../gmail/config"
import { createFakeGmail, rfc822 } from "../gmail/fake-gmail.test-support"
import { syncGmail } from "../gmail/sync"
import { resolveConfig } from "../proton/config"
import { MemorySource } from "../proton/memory-source.test-support"
import { syncProton } from "../proton/sync"
import {
  isOutgoingMail,
  ownerAddresses,
  recordSentSenders,
  sentMailUnknown,
  sentPassPending,
} from "./sent"

const OWNER = "owner@example.com"
const ALIAS = "alias@example.invalid"
const PARTNER = "partner@example.com"
const DAY = 86_400_000

let fixture: LedgerFixture
beforeEach(async () => {
  fixture = await ledgerFixture()
})
afterEach(() => fixture.db.close())

describe("answered from the sent folder", () => {
  const asked = "Mon, 05 Oct 2026 10:00:00 +0000"
  const answered = "Mon, 05 Oct 2026 12:00:00 +0000"
  const threeDaysLater = new Date(Date.parse(answered) + 3 * DAY)

  const sync = async () => {
    const profile = createProfileStore(fixture.db, {
      audit: () => Promise.resolve(),
    })
    await profile.setDefaultEntityId(fixture.property.id)
    return { accountRef: OWNER, entities: profile }
  }
  const run = () =>
    syncReplyObligations(threeDaysLater, {
      timezone: "Etc/UTC",
      db: fixture.db,
      me: [OWNER],
      repliesOwed: { afterDays: 2 },
      waitingOn: { afterDays: 5 },
      excludeSenders: [],
    })
  const statuses = () => listObligations(fixture.db).map((o) => o.status)

  const question = rfc822({
    messageId: "ask@example.invalid",
    subject: "Quote",
    body: "Can you send the quote?",
    from: PARTNER,
    to: OWNER,
    date: asked,
  })
  const answer = [
    `From: ${ALIAS}`,
    `To: ${PARTNER}`,
    "Subject: Re: Quote",
    "Message-ID: <answer@example.invalid>",
    "In-Reply-To: <ask@example.invalid>",
    "References: <ask@example.invalid>",
    `Date: ${answered}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Attached.",
  ].join("\r\n")

  test("Gmail: nothing is owed while only the inbox is read, and nothing after SENT", async () => {
    const account = await sync()
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    gmail.add({
      id: "g1",
      threadId: "t1",
      labelIds: ["INBOX"],
      raw: question,
    })
    gmail.add({ id: "g2", threadId: "t1", labelIds: ["SENT"], raw: answer })

    await syncGmail(
      fixture.db,
      client,
      resolveGmailConfig({ labels: ["INBOX"] }),
      account
    )
    expect(sentPassPending(fixture.db)).toBe(true)
    expect((await run()).created).toBe(0)

    await syncGmail(fixture.db, client, resolveGmailConfig(), account)
    expect(sentPassPending(fixture.db)).toBe(false)
    expect(ownerAddresses(fixture.db, [OWNER])).toEqual(new Set([OWNER, ALIAS]))
    expect((await run()).created).toBe(0)
    expect(statuses()).toEqual([])
  })

  test("Gmail: a message with both labels is stored once", async () => {
    const account = await sync()
    const gmail = createFakeGmail()
    gmail.add({
      id: "g1",
      threadId: "t1",
      labelIds: ["INBOX", "SENT"],
      raw: question,
    })
    await syncGmail(
      fixture.db,
      createGmailClient(gmail.transport),
      resolveGmailConfig(),
      account
    )
    expect(
      fixture.db.prepare("SELECT COUNT(*) AS n FROM documents").get()?.["n"]
    ).toBe(1)
  })

  test("Gmail: a row made before the answer arrived is closed by the next SENT run", async () => {
    const account = await sync()
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    gmail.add({ id: "g1", threadId: "t1", labelIds: ["INBOX"], raw: question })
    await syncGmail(fixture.db, client, resolveGmailConfig(), account)
    expect((await run()).created).toBe(1)

    gmail.add({ id: "g2", threadId: "t1", labelIds: ["SENT"], raw: answer })
    await syncGmail(fixture.db, client, resolveGmailConfig(), account)
    expect((await run()).resolved).toBe(1)
    expect(statuses()).toEqual(["done"])
  })

  test("Proton: nothing is owed while only the inbox is read, and nothing after Sent", async () => {
    const account = await sync()
    const source = new MemorySource()
    const encode = (text: string) => new TextEncoder().encode(text)
    source.addFolder("INBOX", "7", [{ uid: 1, raw: encode(question) }])
    source.addFolder("Sent", "7", [{ uid: 1, raw: encode(answer) }])
    const profile = account.entities
    const config = resolveConfig({ username: OWNER })

    await syncProton(
      fixture.db,
      source,
      { ...config, folders: ["INBOX"] },
      profile
    )
    expect((await run()).created).toBe(0)

    await syncProton(fixture.db, source, config, profile)
    expect(sentPassPending(fixture.db)).toBe(false)
    expect(ownerAddresses(fixture.db, [OWNER])).toEqual(new Set([OWNER, ALIAS]))
    expect((await run()).created).toBe(0)
    expect(statuses()).toEqual([])
  })

  test("Proton: the owner's sent mail gets no phishing check", async () => {
    const account = await sync()
    const source = new MemorySource()
    const flagged = (id: string) =>
      new TextEncoder().encode(
        [
          `From: ${PARTNER}`,
          `To: ${OWNER}`,
          "Reply-To: other@example.invalid",
          `Message-ID: <${id}@example.invalid>`,
          `Date: ${asked}`,
          "",
          "Hello.",
        ].join("\r\n")
      )
    source.addFolder("INBOX", "7", [{ uid: 1, raw: flagged("in") }])
    source.addFolder("Sent", "7", [{ uid: 1, raw: flagged("out") }])
    await syncProton(
      fixture.db,
      source,
      resolveConfig({ username: OWNER }),
      account.entities
    )
    expect(
      fixture.db
        .prepare(
          `SELECT DISTINCT t.message_id FROM mail_message_signals s
           JOIN document_text t ON t.sha256 = s.sha256`
        )
        .all()
        .map((row) => row["message_id"])
    ).toEqual(["<in@example.invalid>"])
  })

  test("a sent pass that fails part way stays pending", async () => {
    const account = await sync()
    const source = new MemorySource()
    source.addFolder("INBOX", "7", [
      { uid: 1, raw: new TextEncoder().encode(question) },
    ])
    await expect(
      syncProton(
        fixture.db,
        source,
        resolveConfig({ username: OWNER }),
        account.entities
      )
    ).rejects.toThrow()
    expect(sentPassPending(fixture.db)).toBe(true)
  })
})

describe("the mail read from a sent folder", () => {
  const letter = (id: string, from: string, to: string, extra = ""): string =>
    [
      `From: ${from}`,
      `To: ${to}`,
      ...(extra === "" ? [] : [extra]),
      "Subject: Plot",
      `Message-ID: <${id}@example.invalid>`,
      "Date: Mon, 05 Oct 2026 10:00:00 +0000",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello.",
    ].join("\r\n")
  const named = () =>
    fixture.db
      .prepare(
        `SELECT t.message_id FROM mail_sent s JOIN document_text t ON t.sha256 = s.sha256
         ORDER BY t.message_id`
      )
      .all()
      .map((row) => row["message_id"])
  const entities = async () => {
    const profile = createProfileStore(fixture.db, {
      audit: () => Promise.resolve(),
    })
    await profile.setDefaultEntityId(fixture.property.id)
    return profile
  }

  test("Gmail: names what has the sent label, whatever else says it is from the owner", async () => {
    const account = { accountRef: OWNER, entities: await entities() }
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    const add = (id: string, labelIds: string[], raw: string) =>
      gmail.add({ id, threadId: id, labelIds, raw })
    add("own", ["SENT"], letter("own", OWNER, PARTNER))
    // Read from the inbox first, so it is stored before the sent label is read.
    add("self", ["INBOX", "SENT"], letter("self", OWNER, OWNER))
    add("forged", ["INBOX"], letter("forged", OWNER, "eve@example.org"))
    await syncGmail(fixture.db, client, resolveGmailConfig(), account)
    expect(named()).toEqual(["<own@example.invalid>", "<self@example.invalid>"])
    expect(sentMailUnknown(fixture.db)).toBe(false)
  })

  test("Proton: names what was read there, beside another mail with the same id", async () => {
    const profile = await entities()
    const source = new MemorySource()
    const encode = (text: string) => new TextEncoder().encode(text)
    const self = letter("self", OWNER, OWNER)
    source.addFolder("INBOX", "7", [
      { uid: 1, raw: encode(self) },
      // A list sends the owner's own message back with a header added.
      {
        uid: 2,
        raw: encode(letter("list", OWNER, "all@example.org", "X-List: all")),
      },
      { uid: 3, raw: encode(letter("forged", OWNER, "eve@example.org")) },
    ])
    source.addFolder("Sent", "7", [
      { uid: 1, raw: encode(self) },
      { uid: 2, raw: encode(letter("list", OWNER, "all@example.org")) },
      { uid: 3, raw: encode(letter("own", OWNER, PARTNER)) },
    ])
    await syncProton(
      fixture.db,
      source,
      resolveConfig({ username: OWNER }),
      profile
    )
    expect(named()).toEqual([
      "<list@example.invalid>",
      "<own@example.invalid>",
      "<self@example.invalid>",
    ])
    // Only the one read there, without the header of the list.
    expect(
      fixture.db.prepare("SELECT count(*) AS n FROM mail_sent").get()?.["n"]
    ).toBe(3)
    expect(
      fixture.db.prepare("SELECT count(*) AS n FROM documents").get()?.["n"]
    ).toBe(5)
  })

  test("an index from before is read through once more, and stores nothing twice", async () => {
    const account = { accountRef: OWNER, entities: await entities() }
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    gmail.add({
      id: "own",
      threadId: "own",
      labelIds: ["SENT"],
      raw: letter("own", OWNER, PARTNER),
    })
    await syncGmail(fixture.db, client, resolveGmailConfig(), account)
    // As the version before this one left it.
    fixture.db.exec(
      "DELETE FROM mail_sent; DELETE FROM cursors WHERE stream = 'sent-named'"
    )
    fixture.db.exec("DELETE FROM cursors WHERE stream = 'SENT'")
    expect(sentMailUnknown(fixture.db)).toBe(true)
    expect(sentPassPending(fixture.db)).toBe(false)
    const [, again] = await syncGmail(
      fixture.db,
      client,
      resolveGmailConfig(),
      account
    )
    expect(again).toMatchObject({ label: "SENT", inserted: 0, skipped: 1 })
    expect(named()).toEqual(["<own@example.invalid>"])
    expect(sentMailUnknown(fixture.db)).toBe(false)
  })
})

test("an address of the owner's in another script is known by both of its forms", () => {
  recordSentSenders(fixture.db, "proton", [
    { addresses: [{ role: "from", address: "Me@Hügel.example" }] },
  ])
  expect(ownerAddresses(fixture.db, [OWNER])).toEqual(
    new Set([OWNER, "me@hügel.example", "me@xn--hgel-0ra.example"])
  )
})

describe("outgoing mail", () => {
  const store = (
    id: string,
    from: string,
    to: string[],
    over: Partial<IndexedDocument> = {}
  ): string => {
    const document = testDoc(id, {
      entityId: fixture.property.id,
      addresses: [
        { role: "from", address: from },
        ...to.map((address) => ({ role: "to" as const, address })),
      ],
      ...over,
    })
    ingestBatch(fixture.db, {
      connector: "gmail",
      stream: "SENT",
      nextCursor: id,
      documents: [document],
    })
    return document.sha256
  }

  test.each([
    ["mail to someone else", OWNER, [PARTNER], true],
    ["a note to the owner alone", OWNER, [OWNER], false],
    ["mail from someone else", PARTNER, [OWNER], false],
    [
      "mail from the owner in other letter case",
      "Owner@Example.com",
      [PARTNER],
      true,
    ],
  ])("%s", (_name, from, to, outgoing) => {
    expect(isOutgoingMail(fixture.db, store("m", from, to), [OWNER])).toBe(
      outgoing
    )
  })

  test("counts an alias seen on sent mail", () => {
    const id = store("m", ALIAS, [PARTNER])
    expect(isOutgoingMail(fixture.db, id, [OWNER])).toBe(false)
    recordSentSenders(fixture.db, "gmail", [
      { addresses: [{ role: "from", address: ALIAS }] },
    ])
    expect(isOutgoingMail(fixture.db, id, [OWNER])).toBe(true)
  })

  test("an attachment follows its message", () => {
    store("parent", OWNER, [PARTNER])
    const attachment = store("file", "", [], {
      mime: "application/pdf",
      headers: { attachmentOf: "ref-parent" },
      addresses: [],
    })
    expect(isOutgoingMail(fixture.db, attachment, [OWNER])).toBe(true)
  })

  test("a file from outside the mail sources never is", () => {
    const id = store("m", OWNER, [PARTNER], { source: "drive" })
    expect(isOutgoingMail(fixture.db, id, [OWNER])).toBe(false)
  })
})
