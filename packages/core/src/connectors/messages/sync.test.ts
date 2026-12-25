import type { DatabaseSync } from "node:sqlite"
import type {
  GateMessagesPresentRequest,
  GateMessagesSyncPage,
  GateMessagesSyncRequest,
  MessagesMessage,
} from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { openIndex } from "../../index/schema"
import { search } from "../../index/search"
import { ingestBatch } from "../../index/ingest"
import {
  MESSAGES_PAGE_LIMIT,
  MESSAGES_PRESENT_BATCH,
  messageDigest,
  normalizeMessageText,
  storedCursor,
  sweepDeletedMessages,
  syncMessages,
} from "./sync"
import { CHOICE } from "./messages.test-support"
import type { MessagesClient } from "./sync"

// Synthetic only: invented handles at example.invalid and the fictional 555-01xx range.
const ALICE = "alice@example.invalid"
const BOB = "+15555550123"
const CHAT_A = "iMessage;-;alice@example.invalid"
const CHAT_B = "SMS;-;+15555550123"

function message(
  guid: string,
  text: string | MessagesMessage["content"],
  extra: Partial<MessagesMessage> = {}
): MessagesMessage {
  return {
    rowid: 1,
    guid,
    chat: CHAT_A,
    service: "iMessage",
    sender: ALICE,
    fromMe: false,
    sentAt: "2026-11-02T09:00:00Z",
    content: typeof text === "string" ? { kind: "text", text } : text,
    attachments: [],
    ...extra,
  }
}

function page(
  messages: MessagesMessage[],
  extra: Partial<GateMessagesSyncPage> = {}
): GateMessagesSyncPage {
  return {
    choice: CHOICE,
    conversations: [CHAT_A, CHAT_B],
    messages,
    nextCursor: { rowid: messages.length, changedAt: "0" },
    more: false,
    ...extra,
  }
}

/** A fake gate that serves `pages` in order and answers `present` from `present`. */
function fakeClient(
  pages: GateMessagesSyncPage[],
  present: (guids: readonly string[]) => string[] = (guids) => [...guids]
) {
  const syncs: GateMessagesSyncRequest[] = []
  const presents: GateMessagesPresentRequest[] = []
  let next = 0
  const client: Pick<MessagesClient, "sync" | "present"> = {
    sync(request) {
      syncs.push(request)
      const served = pages[Math.min(next, pages.length - 1)]
      next++
      if (served === undefined) throw new Error("no page")
      return Promise.resolve(served)
    },
    present(request) {
      presents.push(request)
      return Promise.resolve({ present: present(request.guids) })
    },
  }
  return { client, syncs, presents }
}

const entities = { getDefaultEntityId: () => Promise.resolve(null) }

let db: DatabaseSync
beforeEach(() => {
  db = openIndex(":memory:")
})

const found = (text: string): string[] =>
  search(db, { text, source: "messages" }).map((hit) => hit.sourceRef)

function head(guid: string): string | null | undefined {
  const row = db
    .prepare(
      "SELECT sha256 FROM document_heads WHERE source = 'messages' AND source_ref = ?"
    )
    .get(guid)
  if (row === undefined) return undefined
  const sha = row["sha256"]
  return typeof sha === "string" ? sha : null
}

async function sync(pages: GateMessagesSyncPage[]) {
  const fake = fakeClient(pages)
  const result = await syncMessages({ db, client: fake.client, entities })
  return { ...fake, result }
}

describe("syncMessages", () => {
  test("stores a text message as one searchable document with its facts", async () => {
    const m = message("g-1", "Lunch at the harbour on Friday?", {
      attachments: [{ name: "menu.pdf", mime: "application/pdf", bytes: 2048 }],
      replyTo: "g-0",
    })
    const { result } = await sync([page([m])])
    expect(result).toEqual({ pages: 1, messages: 1, ingested: 1, removed: 0 })
    expect(found("harbour")).toEqual(["g-1"])
    expect(head("g-1")).toBe(messageDigest(m))
    const doc = db
      .prepare(
        `SELECT d.mime, t.body, t.thread_id, t.occurred_at FROM documents d
         JOIN document_text t USING (sha256) WHERE d.source_ref = 'g-1'`
      )
      .get()
    expect(doc).toEqual({
      mime: "application/x-eido-message",
      body: "Lunch at the harbour on Friday?",
      thread_id: `messages:${CHAT_A}`,
      occurred_at: "2026-11-02T09:00:00Z",
    })
    const facts = db
      .prepare(
        "SELECT chat, service, sender, from_me, reply_to, attachments_json FROM message_facts"
      )
      .get()
    expect(facts).toEqual({
      chat: CHAT_A,
      service: "iMessage",
      sender: ALICE,
      from_me: 0,
      reply_to: "g-0",
      attachments_json:
        '[{"name":"menu.pdf","mime":"application/pdf","bytes":2048}]',
    })
  })

  test("a message the owner sent has no sender name", async () => {
    const mine = message("g-1", "On my way", { fromMe: true })
    delete mine.sender
    await sync([page([mine])])
    expect(
      db.prepare("SELECT sender, from_me FROM message_facts").get()
    ).toEqual({ sender: null, from_me: 1 })
    expect(db.prepare("SELECT count(*) AS n FROM name_keys").get()).toEqual({
      n: 0,
    })
  })

  test("the owner's messages without text are kept as sent, until unsent or their conversation leaves the list", async () => {
    const mine = (
      guid: string,
      content: MessagesMessage["content"],
      chat = CHAT_A
    ): MessagesMessage => {
      const m = message(guid, content, { fromMe: true, chat })
      delete m.sender
      return m
    }
    const kept = (): unknown[] =>
      db
        .prepare(
          "SELECT guid, chat, sent_at FROM message_answers ORDER BY guid"
        )
        .all()
        .map((row) => ({ ...row }))
    const answer = (guid: string, chat = CHAT_A) => ({
      guid,
      chat,
      sent_at: "2026-11-02T09:00:00Z",
    })
    await sync([
      page([
        mine("photo", { kind: "none" }),
        mine("code", { kind: "redacted", reason: "verification-code" }),
        mine("words", { kind: "text", text: "On my way" }),
        mine("other", { kind: "none" }, CHAT_B),
        message("theirs", { kind: "none" }),
      ]),
    ])
    expect(kept()).toEqual([
      answer("code"),
      answer("other", CHAT_B),
      answer("photo"),
    ])
    await sync([
      page([mine("photo", { kind: "unsent" })], { conversations: [CHAT_A] }),
    ])
    expect(kept()).toEqual([answer("code")])
  })

  test("a repeated page changes nothing", async () => {
    const p = page([message("g-1", "Bring the blue folder")])
    await sync([p])
    const before = db.prepare("SELECT count(*) AS n FROM documents").get()
    const { result } = await sync([p])
    expect(result.ingested).toBe(0)
    expect(result.removed).toBe(0)
    expect(db.prepare("SELECT count(*) AS n FROM documents").get()).toEqual(
      before
    )
    expect(found("folder")).toEqual(["g-1"])
  })

  test("an edit replaces the head and the old text is no longer searchable", async () => {
    await sync([page([message("g-1", "Meet at the lighthouse")])])
    const edited = message("g-1", "Meet at the boathouse", {
      editedAt: "2026-11-02T09:05:00Z",
    })
    const { result } = await sync([page([edited])])
    expect(result).toMatchObject({ ingested: 1, removed: 1 })
    expect(head("g-1")).toBe(messageDigest(edited))
    expect(found("lighthouse")).toEqual([])
    expect(found("boathouse")).toEqual(["g-1"])
    expect(db.prepare("SELECT count(*) AS n FROM message_facts").get()).toEqual(
      { n: 1 }
    )
  })

  test.each([
    ["unsent", { kind: "unsent" }],
    ["redacted", { kind: "redacted", reason: "verification-code" }],
    ["none", { kind: "none" }],
  ] as const)(
    "%s content removes the earlier text and stores none",
    async (_name, content) => {
      await sync([page([message("g-1", "Your table code is walnut")])])
      const { result } = await sync([page([message("g-1", content)])])
      expect(result).toMatchObject({ ingested: 0, removed: 1 })
      expect(found("walnut")).toEqual([])
      expect(head("g-1")).toBeNull()
      expect(
        db.prepare("SELECT count(*) AS n FROM message_facts").get()
      ).toEqual({ n: 0 })
    }
  )

  test("text that is only noise is stored as no text", async () => {
    const { result } = await sync([page([message("g-1", "￼ \u0007")])])
    expect(result.ingested).toBe(0)
    expect(db.prepare("SELECT count(*) AS n FROM documents").get()).toEqual({
      n: 0,
    })
  })

  test("the last version of a guid on a page wins", async () => {
    await sync([
      page([
        message("g-1", "Draft about pelicans"),
        message("g-1", "Final about otters", {
          editedAt: "2026-11-02T09:01:00Z",
        }),
      ]),
    ])
    expect(found("pelicans")).toEqual([])
    expect(found("otters")).toEqual(["g-1"])
  })

  test("a conversation dropped from the allowlist loses its text", async () => {
    await sync([
      page([
        message("g-a", "Alpha about kayaks"),
        message("g-b", "Bravo about kayaks", { chat: CHAT_B, sender: BOB }),
      ]),
    ])
    const { result } = await sync([page([], { conversations: [CHAT_A] })])
    expect(result.removed).toBe(1)
    expect(found("kayaks")).toEqual(["g-a"])
    expect(head("g-b")).toBeNull()
  })

  test("the cursor is stored and sent back, and `more` pages until done", async () => {
    const first = page([message("g-1", "One about quinces", { rowid: 7 })], {
      nextCursor: { rowid: 7, changedAt: "800000000000000000" },
      more: true,
    })
    const second = page([message("g-2", "Two about quinces", { rowid: 9 })], {
      nextCursor: { rowid: 9, changedAt: "800000000000000001" },
    })
    const { syncs, result } = await sync([first, second])
    expect(result).toEqual({ pages: 2, messages: 2, ingested: 2, removed: 0 })
    expect(syncs).toEqual([
      { cursor: null, limit: MESSAGES_PAGE_LIMIT },
      {
        cursor: { rowid: 7, changedAt: "800000000000000000" },
        limit: MESSAGES_PAGE_LIMIT,
      },
    ])
    expect(storedCursor(db)).toEqual({
      rowid: 9,
      changedAt: "800000000000000001",
    })
    const again = await sync([
      page([], { nextCursor: { rowid: 9, changedAt: "800000000000000001" } }),
    ])
    expect(again.syncs[0]?.cursor).toEqual({
      rowid: 9,
      changedAt: "800000000000000001",
    })
  })

  test("a removed message never comes back on a later sync", async () => {
    const original = message("g-1", "Secret plan about marmalade")
    await sync([page([original])])
    await sync([page([message("g-1", { kind: "unsent" })])])
    const { result } = await sync([page([original])])
    expect(result.ingested).toBe(0)
    expect(found("marmalade")).toEqual([])
    expect(head("g-1")).toBeNull()
  })

  test("an edited-away version never comes back either", async () => {
    const v1 = message("g-1", "Version about ferns")
    const v2 = message("g-1", "Version about moss", {
      editedAt: "2026-11-02T09:05:00Z",
    })
    await sync([page([v1])])
    await sync([page([v2])])
    await sync([page([v1])])
    expect(found("ferns")).toEqual([])
    expect(head("g-1")).toBe(messageDigest(v2))
  })

  test("a failed page leaves the earlier pages and their cursor stored", async () => {
    const first = page([message("g-1", "Kept about lanterns")], {
      nextCursor: { rowid: 1, changedAt: "5" },
      more: true,
    })
    let calls = 0
    const client: Pick<MessagesClient, "sync"> = {
      sync: () => {
        calls++
        return calls === 1
          ? Promise.resolve(first)
          : Promise.reject(new Error("gate down"))
      },
    }
    await expect(syncMessages({ db, client, entities })).rejects.toThrow(
      "gate down"
    )
    expect(found("lanterns")).toEqual(["g-1"])
    expect(storedCursor(db)).toEqual({ rowid: 1, changedAt: "5" })
  })

  test("the default entity is stamped on each document", async () => {
    await syncMessages({
      db,
      client: fakeClient([page([message("g-1", "Stamped")])]).client,
      entities: { getDefaultEntityId: () => Promise.resolve("ent-1") },
    })
    expect(db.prepare("SELECT entity_id FROM documents").get()).toEqual({
      entity_id: "ent-1",
    })
  })
})

describe("sweepDeletedMessages", () => {
  test("removes the text of every indexed message the gate no longer has", async () => {
    await sync([
      page([
        message("g-1", "Stays about acorns"),
        message("g-2", "Deleted about acorns"),
      ]),
    ])
    const fake = fakeClient([page([])], (guids) =>
      guids.filter((g) => g !== "g-2")
    )
    const result = await sweepDeletedMessages({ db, client: fake.client })
    expect(result).toEqual({ checked: 2, removed: 1 })
    expect(fake.presents).toEqual([{ guids: ["g-1", "g-2"] }])
    expect(found("acorns")).toEqual(["g-1"])
    // A purged message is not asked about again.
    const next = fakeClient([page([])])
    await sweepDeletedMessages({ db, client: next.client })
    expect(next.presents).toEqual([{ guids: ["g-1"] }])
  })

  test("asks in batches of at most MESSAGES_PRESENT_BATCH guids", async () => {
    const guids = Array.from(
      { length: MESSAGES_PRESENT_BATCH + 2 },
      (_, i) => `g-${String(i).padStart(5, "0")}`
    )
    const now = new Date().toISOString()
    db.exec("BEGIN")
    const insertDoc = db.prepare(
      "INSERT INTO documents (sha256, source, source_ref, mime, ingested_at) VALUES (?, 'messages', ?, 'application/x-eido-message', ?)"
    )
    const insertHead = db.prepare(
      "INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES ('messages', ?, ?, ?)"
    )
    guids.forEach((guid, i) => {
      const sha = i.toString(16).padStart(64, "0")
      insertDoc.run(sha, guid, now)
      insertHead.run(guid, sha, now)
    })
    db.exec("COMMIT")
    const fake = fakeClient([page([])], (asked) => [...asked])
    const result = await sweepDeletedMessages({ db, client: fake.client })
    expect(result).toEqual({ checked: MESSAGES_PRESENT_BATCH + 2, removed: 0 })
    expect(fake.presents.map((p) => p.guids.length)).toEqual([
      MESSAGES_PRESENT_BATCH,
      2,
    ])
    expect(fake.presents[1]?.guids).toEqual(guids.slice(-2))
  })

  test("a failed purge rolls the batch back", async () => {
    await sync([page([message("g-1", "Rollback about pears")])])
    db.exec(
      "CREATE TEMP TRIGGER fail_purge BEFORE DELETE ON message_facts BEGIN SELECT RAISE(ABORT, 'boom'); END"
    )
    const fake = fakeClient([page([])], () => [])
    await expect(
      sweepDeletedMessages({ db, client: fake.client })
    ).rejects.toThrow("boom")
    expect(found("pears")).toEqual(["g-1"])
    expect(db.isTransaction).toBe(false)
  })
})

describe("storedCursor", () => {
  function storeCursor(cursor: string): void {
    ingestBatch(db, {
      connector: "messages",
      stream: "messages",
      documents: [],
      nextCursor: cursor,
    })
  }

  test("is null before any sync", () => {
    expect(storedCursor(db)).toBeNull()
  })

  test.each([
    ["not JSON", "{"],
    ["not an object", "7"],
    ["a negative rowid", '{"rowid":-1,"changedAt":"0"}'],
    ["a fractional rowid", '{"rowid":1.5,"changedAt":"0"}'],
    ["a numeric changedAt", '{"rowid":1,"changedAt":0}'],
    ["a non-decimal changedAt", '{"rowid":1,"changedAt":"1e9"}'],
  ])("is null for %s, so the sync starts over", (_name, cursor) => {
    storeCursor(cursor)
    expect(storedCursor(db)).toBeNull()
  })
})

describe("normalizeMessageText", () => {
  test("joins line endings, composes, and drops invisible and control characters", () => {
    expect(
      normalizeMessageText("  Café\r\nsee​ you￼\u0000\u0085\ttoday\rok � ")
    ).toBe("Café\nsee you\ttoday\nok")
  })
})
