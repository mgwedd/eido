import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { markSentComplete, recordSentSenders } from "../connectors/mail/sent"
import { ingestBatch } from "../index/ingest"
import { createObligationStateStore } from "../ledger/obligation-state"
import { listObligations } from "../ledger/store"
import { ledgerFixture, sha } from "../ledger/ledger.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { openDataDb } from "../ledger/db"
import {
  detectReplies,
  REPLY_RECENCY_DAYS,
  syncReplyObligations,
} from "./replies"
import type { RepliesConfig } from "./replies"

let fixture: LedgerFixture
let cfg: RepliesConfig & { timezone: string }
const own = "owner@example.com"
const other = "partner@example.com"
const at = (day: number): string =>
  new Date(Date.UTC(2026, 0, day)).toISOString()

beforeEach(async () => {
  fixture = await ledgerFixture()
  markSentComplete(fixture.db, "gmail")
  markSentComplete(fixture.db, "proton")
  cfg = {
    timezone: "Etc/UTC",
    db: fixture.db,
    me: [own, "alias@example.com"],
    repliesOwed: { afterDays: 2 },
    waitingOn: { afterDays: 5 },
    excludeSenders: [],
  }
})

afterEach(() => fixture.db.close())

function mail(input: {
  id: string
  at: string
  from: string
  to?: string[]
  cc?: string[]
  bcc?: string[]
  body: string
  subject?: string
  replyTo?: string
  refs?: string[]
  list?: boolean
  auto?: string
  precedence?: string
  entity?: string
  source?: string
  mailboxId?: string
  threadId?: string
}) {
  const source = input.source ?? "gmail"
  const sha = `${input.id}-${source}`.padEnd(64, "0").slice(0, 64)
  ingestBatch(fixture.db, {
    connector: source,
    stream: source,
    nextCursor: input.id,
    documents: [
      {
        sha256: sha,
        source,
        sourceRef: `${source}:${input.id}`,
        mime: "message/rfc822",
        entityId: input.entity ?? fixture.property.id,
        title: input.subject ?? "Quote",
        body: input.body,
        occurredAt: input.at,
        headers: {
          messageId: `<${input.id}@example.com>`,
          threadId: input.threadId ?? input.id,
          ...(input.replyTo === undefined ? {} : { inReplyTo: input.replyTo }),
          references: input.refs ?? [],
        },
        addresses: [
          { role: "from", address: input.from },
          ...(input.to ?? []).map((address) => ({
            role: "to" as const,
            address,
          })),
          ...(input.cc ?? []).map((address) => ({
            role: "cc" as const,
            address,
          })),
          ...(input.bcc ?? []).map((address) => ({
            role: "bcc" as const,
            address,
          })),
        ],
        mailFacts: {
          listUnsubscribe: input.list ?? false,
          ...(input.auto === undefined ? {} : { autoSubmitted: input.auto }),
          ...(input.precedence === undefined
            ? {}
            : { precedence: input.precedence }),
        },
        mailboxId: input.mailboxId ?? `${source}-account@example.invalid`,
      },
    ],
  })
  return sha
}

const run = (day: number) =>
  syncReplyObligations(new Date(Date.UTC(2026, 0, day)), cfg)

describe("reply obligations", () => {
  test("a reply is due on the owner's day, not the UTC one", async () => {
    // 8 PM on January 1 in New York, with two days to answer.
    mail({
      id: "evening",
      at: "2026-01-02T01:00:00.000Z",
      from: other,
      to: [own],
      body: "Can you confirm?",
    })
    cfg = { ...cfg, timezone: "America/New_York" }
    await run(5)
    expect(fixture.db.prepare("SELECT due_at FROM obligations").all()).toEqual([
      { due_at: "2026-01-03" },
    ])
  })

  // Core runs this over the whole mailbox on its only thread: work per mail blocks every sync.
  test("runs the same statements for a tracked mailbox of any size", async () => {
    const statements = async (): Promise<number> => {
      const prepare = vi.spyOn(fixture.db, "prepare")
      await run(20)
      const count = prepare.mock.calls.length
      prepare.mockRestore()
      return count
    }
    const receive = (id: string) =>
      mail({
        id,
        at: at(1),
        from: other,
        to: [own],
        body: "Please send the quote.",
      })
    receive("first")
    expect((await run(20)).created).toBe(1)
    const one = await statements()
    for (let index = 0; index < 5; index++) receive(`later-${String(index)}`)
    expect((await run(20)).created).toBe(5)
    expect(await statements()).toBe(one)
  })

  test("creates one sourced owed obligation at N days and deduplicates the same message across mailboxes and runs", async () => {
    const sha = mail({
      id: "incoming",
      at: at(1),
      from: other,
      to: [own],
      body: "Please send the quote.",
    })
    expect((await run(2)).created).toBe(0)
    expect(detectReplies(new Date(Date.UTC(2026, 0, 3)), cfg)[0]?.dueAt).toBe(
      "2026-01-03T00:00:00.000Z"
    )
    expect(await run(3)).toEqual({ created: 1, resolved: 0, dismissed: 0 })
    expect((await run(4)).created).toBe(0)
    mail({
      id: "incoming",
      at: at(1),
      from: other,
      to: [own],
      body: "Please send the quote.",
      source: "proton",
    })
    expect((await run(4)).created).toBe(0)
    const [obligation] = listObligations(fixture.db)
    expect(obligation).toMatchObject({
      direction: "owed",
      dueAt: "2026-01-03",
      docId: sha,
    })
    const source = String(
      fixture.db
        .prepare("SELECT body FROM document_text WHERE sha256 = ?")
        .get(sha)?.["body"]
    )
    expect(source.slice(obligation?.span.start, obligation?.span.end)).toBe(
      "Please send the quote."
    )
  })

  test.each([
    ["List-Unsubscribe", { list: true }],
    ["Auto-Submitted", { auto: "auto-generated" }],
    ["bulk precedence", { precedence: "bulk" }],
    ["no-reply sender", { from: "no-reply@example.com" }],
    ["Bcc-only owner", { to: [], bcc: [own] }],
  ])("does not create owed obligations for %s", async (_name, extras) => {
    const base = {
      id: "auto",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    }
    mail({ ...base, ...extras })
    expect((await run(8)).created).toBe(0)
  })

  test("resolves an owed obligation on a newer plain reply without requiring another ask", async () => {
    mail({
      id: "request",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you review this?",
    })
    await run(4)
    mail({
      id: "answer",
      at: at(4),
      from: own,
      to: [other],
      body: "Thanks.",
      replyTo: "<request@example.com>",
      refs: ["<request@example.com>"],
    })
    expect(await run(4)).toEqual({ created: 0, resolved: 1, dismissed: 0 })
    expect(listObligations(fixture.db)[0]).toMatchObject({
      status: "done",
      resolutionReason: "replied",
    })
  })

  test("uses the full References chain and resolves after any newer opposite-side message", async () => {
    mail({
      id: "root",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you review?",
    })
    await run(4)
    mail({
      id: "owner-reply",
      at: at(4),
      from: own,
      to: [other],
      body: "Thanks.",
      replyTo: "<root@example.com>",
      refs: ["<root@example.com>"],
    })
    mail({
      id: "partner-followup",
      at: at(5),
      from: other,
      to: [own],
      body: "Any update?",
      replyTo: "<owner-reply@example.com>",
      refs: ["<root@example.com>", "<owner-reply@example.com>"],
    })
    expect(await run(5)).toMatchObject({ created: 0, resolved: 1 })
    mail({
      id: "owner-second-reply",
      at: at(6),
      from: own,
      to: [other],
      body: "I will check.",
      replyTo: "<partner-followup@example.com>",
      refs: [
        "<root@example.com>",
        "<owner-reply@example.com>",
        "<partner-followup@example.com>",
      ],
    })
    expect((await run(8)).created).toBe(0)
    expect(listObligations(fixture.db)[0]?.status).toBe("done")
  })

  test("finds an obligation's current component after late ancestry joins its thread", async () => {
    mail({
      id: "unlinked-inbound",
      at: at(2),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    await run(4)
    mail({
      id: "late-ancestor",
      at: at(1),
      from: own,
      to: [other],
      body: "Original note.",
    })
    await run(4)
    mail({
      id: "later-owner-reply",
      at: at(5),
      from: own,
      to: [other],
      body: "Thanks.",
      replyTo: "<unlinked-inbound@example.com>",
      refs: ["<late-ancestor@example.com>", "<unlinked-inbound@example.com>"],
    })
    expect((await run(5)).resolved).toBe(1)
    expect(listObligations(fixture.db)[0]).toMatchObject({
      status: "done",
      resolutionReason: "replied",
    })
  })

  test("tracks only asks and resolves waiting when an inbound reply arrives", async () => {
    mail({
      id: "sent",
      at: at(1),
      from: own,
      to: [other],
      body: "Please confirm the date.",
    })
    expect((await run(5)).created).toBe(0)
    expect((await run(6)).created).toBe(1)
    mail({
      id: "reply",
      at: at(6),
      from: other,
      to: [own],
      body: "Confirmed.",
      replyTo: "<sent@example.com>",
      refs: ["<sent@example.com>"],
    })
    expect(await run(6)).toEqual({ created: 0, resolved: 1, dismissed: 0 })
    expect(listObligations(fixture.db)[0]).toMatchObject({
      status: "done",
      direction: "waiting",
      party: other,
    })
  })

  test("applies configured sender patterns to the counterparty address", async () => {
    mail({
      id: "excluded",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    expect(
      (
        await syncReplyObligations(new Date(Date.UTC(2026, 0, 4)), {
          ...cfg,
          excludeSenders: ["partner@example\\.com"],
        })
      ).created
    ).toBe(0)
    expect(
      (
        await syncReplyObligations(new Date(Date.UTC(2026, 0, 4)), {
          ...cfg,
          excludeSenders: ["blocked@example\\.com"],
        })
      ).created
    ).toBe(1)
  })

  test("does not create a waiting obligation without a counterparty recipient or source text", async () => {
    mail({ id: "no-recipient", at: at(1), from: own, body: "Please confirm." })
    mail({
      id: "empty-body",
      at: at(1),
      from: own,
      to: [other],
      body: "  \n  ",
    })
    expect((await run(8)).created).toBe(0)
  })

  test("preserves a dismissed anchor across later runs", async () => {
    mail({
      id: "dismiss",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    await run(4)
    fixture.db.prepare("UPDATE obligations SET status = 'dismissed'").run()
    expect((await run(5)).created).toBe(0)
    expect(listObligations(fixture.db)[0]?.status).toBe("dismissed")
  })

  test("does not duplicate an anchor after closing and reopening the ledger", async () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "eido-replies-restart-")),
      "data.db"
    )
    const db = openDataDb(path)
    db.prepare(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES ('restart-entity', 'personal', 'Restart', 'R', '2026-01-01T00:00:00.000Z')"
    ).run()
    const raw = new TextEncoder().encode("restart message")
    const digest = sha(new TextDecoder().decode(raw))
    ingestBatch(db, {
      connector: "gmail",
      stream: "restart",
      nextCursor: "1",
      documents: [
        {
          sha256: digest,
          source: "gmail",
          sourceRef: "restart",
          mime: "message/rfc822",
          entityId: "restart-entity",
          title: "Restart",
          body: "Can you reply?",
          occurredAt: at(1),
          headers: { messageId: "<restart@example.com>", threadId: "restart" },
          addresses: [
            { role: "from", address: other },
            { role: "to", address: own },
          ],
          mailFacts: { listUnsubscribe: false },
          content: raw,
        },
      ],
    })
    markSentComplete(db, "gmail")
    const restartedConfig = { ...cfg, db, ownerEntityId: "restart-entity" }
    expect(
      (
        await syncReplyObligations(
          new Date(Date.UTC(2026, 0, 4)),
          restartedConfig
        )
      ).created
    ).toBe(1)
    db.close()
    const reopened = openDataDb(path)
    expect(
      (
        await syncReplyObligations(new Date(Date.UTC(2026, 0, 5)), {
          ...restartedConfig,
          db: reopened,
        })
      ).created
    ).toBe(0)
    reopened.close()
  })

  test("defers writes while another ledger transaction is active and retries afterward", async () => {
    mail({
      id: "external-transaction",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    fixture.db.exec("BEGIN")
    await expect(run(4)).rejects.toThrow(
      "reply obligation sync deferred while a ledger transaction is active"
    )
    expect(listObligations(fixture.db)).toEqual([])
    fixture.db.exec("ROLLBACK")
    expect((await run(4)).created).toBe(1)
  })

  test("isolates same RFC thread identifiers across entities", async () => {
    mail({
      id: "first",
      threadId: "same-thread",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    mail({
      id: "second",
      threadId: "same-thread",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
      entity: fixture.company.id,
    })
    expect((await run(4)).created).toBe(2)
  })

  test("groups connector-native thread IDs when RFC ancestry headers are absent", async () => {
    mail({
      id: "native-first",
      threadId: "gmail-thread-1",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    mail({
      id: "native-last",
      threadId: "gmail-thread-1",
      at: at(2),
      from: other,
      to: [own],
      body: "Can you reply today?",
    })
    expect((await run(4)).created).toBe(1)
    expect(listObligations(fixture.db)[0]?.anchorMessageId).toBe(
      "<native-last@example.com>"
    )
  })

  test("does not merge equal connector-native thread IDs from different mailbox accounts", async () => {
    mail({
      id: "account-one",
      threadId: "shared-thread-id",
      mailboxId: "one@example.invalid",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    mail({
      id: "account-two",
      threadId: "shared-thread-id",
      mailboxId: "two@example.invalid",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you reply?",
    })
    expect((await run(4)).created).toBe(2)
  })

  test("does not treat a legacy message without stored delivery facts as clean", async () => {
    const raw = new TextEncoder().encode("synthetic legacy RFC822")
    const digest = sha(new TextDecoder().decode(raw))
    ingestBatch(fixture.db, {
      connector: "gmail",
      stream: "legacy",
      nextCursor: "legacy",
      documents: [
        {
          sha256: digest,
          source: "gmail",
          sourceRef: "legacy",
          mime: "message/rfc822",
          entityId: fixture.property.id,
          body: "Can you reply?",
          occurredAt: at(1),
          headers: { messageId: "<legacy@example.com>", threadId: "legacy" },
          addresses: [
            { role: "from", address: other },
            { role: "to", address: own },
          ],
        },
      ],
    })
    expect((await run(4)).created).toBe(0)
    ingestBatch(fixture.db, {
      connector: "gmail",
      stream: "legacy-resync",
      nextCursor: "legacy-resync",
      documents: [
        {
          sha256: digest,
          source: "gmail",
          sourceRef: "legacy",
          mime: "message/rfc822",
          entityId: fixture.property.id,
          body: "Can you reply?",
          occurredAt: at(1),
          headers: { messageId: "<legacy@example.com>", threadId: "legacy" },
          addresses: [
            { role: "from", address: other },
            { role: "to", address: own },
          ],
          mailFacts: { listUnsubscribe: false },
          content: raw,
        },
      ],
    })
    expect((await run(4)).created).toBe(1)
  })
})

describe("sent mail that is still being read", () => {
  const ask = () =>
    mail({
      id: "ask",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you send the quote?",
    })

  test("creates nothing until every synced mail account has read its sent mail", async () => {
    fixture.db.exec("DELETE FROM cursors")
    ask()
    mail({
      id: "other-account",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you call me?",
      source: "proton",
    })
    expect((await run(5)).created).toBe(0)
    markSentComplete(fixture.db, "gmail")
    // The other account may hold the answer.
    expect((await run(5)).created).toBe(0)
    markSentComplete(fixture.db, "proton")
    expect((await run(5)).created).toBe(2)
  })

  test("until then retires only mail that is too old, though a reply already stored still resolves", async () => {
    ask()
    mail({
      id: "second",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you call me?",
    })
    expect((await run(5)).created).toBe(2)
    fixture.db.exec("DELETE FROM cursors WHERE stream = 'sent-complete'")
    mail({
      id: "answer",
      at: at(4),
      from: own,
      to: [other],
      body: "Sent.",
      replyTo: "<ask@example.com>",
      refs: ["<ask@example.com>"],
    })
    // Today's rules would no longer create the second row, but they wait for the sent mail.
    cfg = { ...cfg, excludeSenders: ["^partner@"] }
    expect(await run(6)).toEqual({ created: 0, resolved: 1, dismissed: 0 })
    // Its age needs no sent mail to judge.
    expect(await run(60)).toEqual({ created: 0, resolved: 0, dismissed: 1 })
  })
})

describe("who a reply is owed to", () => {
  const bulk = "Can you confirm your choice?"

  test.each([
    ["a known correspondent who asks nothing", other, "Here it is.", true, 1],
    [
      "a known correspondent at a role address",
      "billing@example.com",
      "Here it is.",
      true,
      1,
    ],
    [
      "a stranger who asks something",
      "sam@example.com",
      "Could you call me?",
      false,
      1,
    ],
    ["a stranger who asks nothing", "sam@example.com", "Here it is.", false, 0],
    ["a notifications mailbox", "notifications@example.com", bulk, false, 0],
    ["a billing mailbox", "billing@example.com", bulk, false, 0],
    [
      "a support mailbox with a plus tag",
      "support+t123@example.com",
      bulk,
      false,
      0,
    ],
    ["an info mailbox", "info@example.com", bulk, false, 0],
    ["a receipts mailbox", "receipts@example.com", bulk, false, 0],
    ["an auto-confirm mailbox", "auto-confirm@example.com", bulk, false, 0],
    ["an order-update mailbox", "order-update@example.com", bulk, false, 0],
    ["a bulk-sending subdomain", "sam@em4421.example.com", bulk, false, 0],
    [
      "a question only in quoted text",
      "sam@example.com",
      "Thanks.\n\nOn Monday, Owner wrote:\n> Can you help?",
      false,
      0,
    ],
    [
      "a question mark only inside a link",
      "sam@example.com",
      "Open https://example.com/a?utm=1",
      false,
      0,
    ],
  ])("%s", async (_name, from, body, known, created) => {
    if (known)
      mail({
        id: "earlier",
        at: at(1),
        from: own,
        to: [from],
        body: "Hello.",
      })
    mail({ id: "incoming", at: at(2), from, to: [own], body })
    expect((await run(5)).created).toBe(created)
  })

  test("takes an address sent mail was seen from as the owner's", async () => {
    const alias = "second-self@example.com"
    mail({
      id: "request",
      at: at(1),
      from: other,
      to: [own],
      body: "Can you send the quote?",
    })
    expect((await run(4)).created).toBe(1)
    mail({
      id: "from-alias",
      at: at(4),
      from: alias,
      to: [other],
      body: "Attached.",
      replyTo: "<request@example.com>",
      refs: ["<request@example.com>"],
    })
    recordSentSenders(fixture.db, "gmail", [
      { addresses: [{ role: "from", address: alias }] },
    ])
    expect((await run(5)).resolved).toBe(1)
  })
})

describe("the recency limit", () => {
  const status = (): unknown[] =>
    listObligations(fixture.db).map((o) => o.status)
  const request = (id = "request") =>
    mail({
      id,
      at: at(1),
      from: other,
      to: [own],
      body: "Can you send the quote?",
    })
  // The mail is from day 1, so this is the first day past the limit.
  const stale = 2 + REPLY_RECENCY_DAYS

  test("creates nothing from mail older than the limit, owed or waiting", async () => {
    request()
    mail({
      id: "unanswered",
      at: at(1),
      from: own,
      to: [other],
      body: "Can you confirm?",
    })
    expect((await run(stale)).created).toBe(0)
    expect((await run(stale - 2)).created).toBe(2)
  })

  test("dismisses an open row once its mail is too old, and only once", async () => {
    request()
    await run(5)
    expect((await run(stale - 2)).dismissed).toBe(0)
    expect((await run(stale)).dismissed).toBe(1)
    expect(status()).toEqual(["dismissed"])
    expect((await run(stale + 1)).dismissed).toBe(0)
  })

  test("leaves a row the owner reopened open", async () => {
    request()
    await run(5)
    const [row] = listObligations(fixture.db)
    const owner = createObligationStateStore(fixture.db, {
      audit: () => Promise.resolve(),
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await owner.change(row?.id ?? 0, "done")
    await owner.change(row?.id ?? 0, "reopen")
    expect((await run(stale + 1)).dismissed).toBe(0)
    expect((await run(stale + 2)).dismissed).toBe(0)
    expect(status()).toEqual(["open"])
  })

  test("never touches a row the owner completed or dismissed, even with a reply", async () => {
    request("done")
    request("dropped")
    await run(5)
    const [first, second] = listObligations(fixture.db)
    const set = fixture.db.prepare(
      "UPDATE obligations SET status = ? WHERE id = ?"
    )
    set.run("done", first?.id ?? 0)
    set.run("dismissed", second?.id ?? 0)
    expect(await run(stale)).toEqual({
      created: 0,
      resolved: 0,
      dismissed: 0,
    })
    expect(status().sort()).toEqual(["dismissed", "done"])
  })
})
