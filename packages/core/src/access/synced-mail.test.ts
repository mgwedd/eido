import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, it } from "vitest"
import { createGmailClient } from "../connectors/gmail/client"
import { resolveGmailConfig } from "../connectors/gmail/config"
import {
  createFakeGmail,
  rfc822,
} from "../connectors/gmail/fake-gmail.test-support"
import { indexGmailMessages, syncGmail } from "../connectors/gmail/sync"
import { resolveConfig } from "../connectors/proton/config"
import { MemorySource } from "../connectors/proton/memory-source.test-support"
import { syncProton } from "../connectors/proton/sync"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { createProfileStore } from "../profile/store"
import type { ProfileStore } from "../profile/store"
import {
  layer,
  line,
  nothingUnasked,
  personGroup,
  senderGroup,
} from "./access.test-support"
import { accessTo } from "./rules"
import { createUnitReader } from "./units"

// From the bytes a provider hands over to what the owner's rules give of the mail (ADR 0023): the
// real sync, the real index and the real rules.

const OWNER = "owner@example.net"
const DANA = "dana@greenhouse.example"
const EVE = "eve@evil.example"
let db: DatabaseSync
let entities: ProfileStore

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entities = createProfileStore(db, { audit: () => Promise.resolve() })
  await entities.setDefaultEntityId(fixture.property.id)
})

const digestOf = (id: string): string =>
  String(
    db
      .prepare("SELECT sha256 FROM document_text WHERE message_id = ?")
      .get(`<${id}@example.org>`)?.["sha256"]
  )

/** What a remote agent sees of a mail when the area gives `area` and a line gives `see`. */
function seen(id: string, group: string, see: number, area: number): number {
  const unit = createUnitReader(
    db,
    () => new Set([OWNER]),
    nothingUnasked
  ).ofDocument(digestOf(id))
  if (unit === undefined) throw new Error("expected the mail")
  const rules = layer(
    [line("area:email", area), line(`group:${group}`, see)],
    [
      personGroup("dana", [DANA]),
      personGroup("eve", [EVE]),
      senderGroup("known", ["written"]),
      senderGroup("business", ["written-business"]),
    ]
  )
  return accessTo([rules], unit, { topics: [], unjudged: [] }, "claude").see
}

const signalsOf = (id: string): unknown[] =>
  db
    .prepare(
      "SELECT kind FROM mail_message_signals WHERE sha256 = ? ORDER BY kind"
    )
    .all(digestOf(id))
    .map((row) => row["kind"])

const checks = (): number =>
  Number(db.prepare("SELECT count(*) AS n FROM mail_checks").get()?.["n"])

/** Leaves the index as the version before senders were checked did. */
function forgetChecks(): void {
  for (const table of ["mail_checks", "mail_message_signals", "mail_addresses"])
    db.exec(`DROP TRIGGER ${table}_no_delete`)
  db.exec(`DELETE FROM mail_checks; DELETE FROM mail_message_signals;
    DELETE FROM mail_addresses WHERE role = 'sender' OR (role = 'from' AND position > 0);
    UPDATE cursors SET cursor = '0' WHERE connector = 'proton' AND stream NOT LIKE 'sent-%'`)
}

const message = (id: string, above: string[], from: string): string =>
  rfc822({
    messageId: `${id}@example.org`,
    subject: "The plot",
    body: `Letter ${id}`,
    from,
    to: OWNER,
    above,
  })

interface Mailbox {
  /** The receiving server's own lines, with what its checks found. */
  above: (results: string) => string[]
  put: (id: string, raw: string, sent?: boolean) => void
  sync: () => Promise<void>
  /** How often a whole message was read. */
  reads: () => number
}

function gmailBox(): Mailbox {
  const gmail = createFakeGmail()
  const client = createGmailClient(gmail.transport)
  return {
    above: (results) => [
      "Received: from out.example.org by mx.google.com with ESMTPS id a1; Mon, 19 Oct 2026",
      `Authentication-Results: mx.google.com; ${results}`,
    ],
    put: (id, raw, sent = false) =>
      gmail.add({
        id,
        threadId: id,
        labelIds: [sent ? "SENT" : "INBOX"],
        raw,
      }),
    sync: async () => {
      await syncGmail(db, client, resolveGmailConfig({ batchSize: 2 }), {
        accountRef: OWNER,
        entities,
      })
    },
    reads: () =>
      gmail.requests.filter(({ url }) => url.includes("format=raw")).length,
  }
}

function protonBox(): Mailbox {
  const source = new MemorySource()
  const kept = { INBOX: [], Sent: [] } as Record<
    "INBOX" | "Sent",
    { uid: number; raw: Uint8Array }[]
  >
  return {
    above: (results) => [
      `Authentication-Results: mail.protonmail.ch; ${results}`,
      "Received: from out.example.org by mailin042.protonmail.ch (Postfix) with ESMTPS id a1; Mon, 19 Oct 2026",
    ],
    put: (_, raw, sent = false) => {
      const folder = kept[sent ? "Sent" : "INBOX"]
      folder.push({
        uid: folder.length + 1,
        raw: new TextEncoder().encode(raw),
      })
    },
    sync: async () => {
      source.addFolder("INBOX", "7", kept.INBOX)
      source.addFolder("Sent", "7", kept.Sent)
      await syncProton(db, source, resolveConfig({ username: OWNER }), entities)
    },
    reads: () => source.calls.filter((call) => call.startsWith("fetch")).length,
  }
}

const PASS = "dkim=pass header.d=greenhouse.example"

describe.each([
  ["Gmail", gmailBox],
  ["Proton", protonBox],
])("mail read from %s", (_, open) => {
  let box: Mailbox
  const add = (id: string, results: string, from = `Dana <${DANA}>`): void =>
    box.put(id, message(id, box.above(results), from))

  beforeEach(() => {
    box = open()
    box.put(
      "own",
      rfc822({
        messageId: "own@example.org",
        subject: "The plot",
        body: "Hello Dana",
        from: OWNER,
        to: DANA,
      }),
      true
    )
  })

  it("is opened by a line for its sender when the check shows it is theirs", async () => {
    add("real", PASS)
    await box.sync()
    for (const group of ["dana", "known", "business"])
      expect(seen("real", group, 100, 5)).toBe(100)
    expect(signalsOf("real")).toEqual([])
  })

  it.each([
    ["fails its checks", "spf=fail smtp.mailfrom=dana@greenhouse.example"],
    ["is a soft fail", "spf=softfail smtp.mailfrom=dana@greenhouse.example"],
    ["has nothing to check", "dkim=none"],
    ["passes for the forger", "dkim=pass header.d=evil.example"],
  ])(
    "invariant: is not when it %s, and gets what the area gives",
    async (_, results) => {
      add("forged", results)
      await box.sync()
      for (const group of ["dana", "known", "business"])
        expect(seen("forged", group, 100, 45)).toBe(45)
      expect(seen("forged", "dana", 0, 45)).toBe(0)
    }
  )

  it("invariant: is opened for nobody and closed for each when it names two senders", async () => {
    add("list", PASS, `${DANA}, ${EVE}`)
    add("twice", PASS, `${DANA}\r\nFrom: ${EVE}`)
    add("behalf", PASS, `${DANA}\r\nSender: ${EVE}`)
    await box.sync()
    for (const id of ["list", "twice", "behalf"])
      for (const group of ["dana", "eve"]) {
        expect(seen(id, group, 100, 5)).toBe(5)
        expect(seen(id, group, 0, 45)).toBe(0)
      }
  })

  it("keeps each failed check, which is shown with the mail", async () => {
    add("forged", "dkim=fail; dmarc=fail; spf=fail")
    await box.sync()
    expect(signalsOf("forged")).toEqual(["dkim_fail", "dmarc_fail", "spf_fail"])
  })

  it("is from nobody while it was stored before that was checked, and is read once more", async () => {
    add("real", PASS)
    add("forged", "dmarc=fail")
    add("twice", PASS, `${DANA}\r\nFrom: ${EVE}`)
    await box.sync()
    const stored = db.prepare("SELECT count(*) AS n FROM documents")
    const before = stored.get()
    forgetChecks()
    expect(seen("real", "dana", 100, 5)).toBe(5)

    await box.sync()
    expect(seen("real", "dana", 100, 5)).toBe(100)
    expect(seen("twice", "dana", 100, 5)).toBe(5)
    expect(seen("twice", "eve", 0, 45)).toBe(0)
    expect(signalsOf("forged")).toEqual(["dmarc_fail"])
    expect(stored.get()).toEqual(before)

    const reads = box.reads()
    await box.sync()
    expect(box.reads()).toBe(reads)
  })
})

describe("mail that only the inbox catch-up reads", () => {
  it("is checked as the sync checks it", async () => {
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    const account = { accountRef: OWNER, entities }
    const add = (id: string, results: string, from: string) =>
      gmail.add({
        id,
        threadId: id,
        labelIds: ["INBOX"],
        raw: message(
          id,
          [
            "Received: from out.example.org by mx.google.com with ESMTPS id a1; Mon, 19 Oct 2026",
            `Authentication-Results: mx.google.com; ${results}`,
          ],
          from
        ),
      })
    add("known", PASS, DANA)
    await syncGmail(db, client, resolveGmailConfig({ batchSize: 2 }), account)
    add("real", PASS, DANA)
    add("forged", "dmarc=fail", DANA)
    add("alike", "dkim=pass", "dana@greenh0use.example")
    await indexGmailMessages(db, client, ["real", "forged", "alike"], account)

    expect(seen("real", "dana", 100, 5)).toBe(100)
    expect(seen("forged", "dana", 100, 5)).toBe(5)
    expect(signalsOf("forged")).toEqual(["dmarc_fail"])
    expect(signalsOf("alike")).toEqual(["lookalike_domain"])
  })
})

describe("mail Gmail no longer has", () => {
  it("stays from nobody, and is not asked for again", async () => {
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    const above = [
      "Received: from out.example.org by mx.google.com with ESMTPS id a1; Mon, 19 Oct 2026",
      `Authentication-Results: mx.google.com; ${PASS}`,
    ]
    for (const id of ["a", "b", "c"])
      gmail.add({
        id,
        threadId: id,
        labelIds: ["INBOX"],
        raw: message(id, above, DANA),
      })
    const sync = () =>
      syncGmail(
        db,
        client,
        resolveGmailConfig({ batchSize: 2, fullSyncLimit: 3 }),
        { accountRef: OWNER, entities }
      )
    await sync()
    forgetChecks()
    gmail.remove("b")
    await sync()
    expect(["a", "b", "c"].map((id) => seen(id, "dana", 100, 5))).toEqual([
      100, 5, 100,
    ])
    const asked = gmail.requests.length
    await sync()
    expect(
      gmail.requests.slice(asked).filter(({ url }) => url.includes("raw"))
    ).toEqual([])
  })

  it("is caught up over several runs, and a run that fails part way loses nothing", async () => {
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    for (const id of ["a", "b", "c", "d", "e"])
      gmail.add({
        id,
        threadId: id,
        labelIds: ["INBOX"],
        raw: message(id, [], DANA),
      })
    const sync = (fullSyncLimit: number) =>
      syncGmail(
        db,
        client,
        resolveGmailConfig({ batchSize: 2, fullSyncLimit }),
        { accountRef: OWNER, entities }
      )
    await sync(5)
    forgetChecks()
    await sync(3)
    expect(checks()).toBe(3)
    let raws = 0
    gmail.failOnce(
      (url) => url.searchParams.get("format") === "raw" && ++raws === 2,
      () => new Response("{}", { status: 503 })
    )
    await expect(sync(3)).rejects.toThrow()
    expect(checks()).toBe(3)
    await sync(3)
    expect(checks()).toBe(5)
  })
})
