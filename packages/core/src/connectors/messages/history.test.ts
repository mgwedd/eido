import type { DatabaseSync } from "node:sqlite"
import type { GateConnectorHealth } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { MIGRATIONS, openIndex } from "../../index/schema"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync as Database } from "node:sqlite"
import { HISTORY_PAGES_PER_RUN } from "./history"
import {
  FakeMessages,
  GROUP_CHAT,
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  own,
  text,
} from "./messages.test-support"
import { createMessagesSyncRuntime } from "./runtime"
import { MESSAGES_PAGE_LIMIT, messageDigest } from "./sync"
import type { MessagesClient } from "./sync"

// What happens to a conversation's texts when the owner opens, closes and opens it again.

let db: DatabaseSync
let mac: FakeMessages
let events: string[]
beforeEach(() => {
  db = openIndex(":memory:")
  mac = new FakeMessages()
  events = []
})
afterEach(() => {
  db.close()
})

const AT = "2030-03-01T10:00:00Z"
const gate = () => ({
  getConnectorHealth: (): Promise<GateConnectorHealth["connectors"]> =>
    Promise.resolve([
      { name: "messages", health: "healthy", consecutiveFailures: 0 },
    ]),
})
/** A new process on the same database. */
const start = (client: MessagesClient = mac.client): (() => Promise<void>) =>
  createMessagesSyncRuntime({
    db,
    gate: gate(),
    client,
    entities: { getDefaultEntityId: () => Promise.resolve(null) },
    log: (event) => events.push(event),
    presentIntervalMs: 0,
  })

/** The texts that can be read and searched, one entry per stored copy. */
const texts = (): string[] =>
  db
    .prepare(
      `SELECT t.body FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
       JOIN document_heads h ON h.sha256 = f.sha256 ORDER BY t.body`
    )
    .all()
    .map((row) => String(row["body"]))
const count = (table: string): number =>
  Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.["n"])
const tobin = (guid: string, body: string) =>
  text(guid, AT, body, { chat: TOBIN_CHAT, sender: TOBIN })

describe("a conversation opened later", () => {
  test("gets its earlier messages, and the others are not read again", async () => {
    mac.open = [MIRA_CHAT]
    mac.write(tobin("t1", "The boat is sold"), text("m1", AT, "Ladder"))
    const run = start()
    await run()
    expect(texts()).toEqual(["Ladder"])

    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    mac.syncs.length = 0
    await run()
    expect(texts()).toEqual(["Ladder", "The boat is sold"])
    expect(mac.syncs).toEqual([
      { cursor: { rowid: 2, changedAt: "0" }, limit: MESSAGES_PAGE_LIMIT },
      { cursor: null, limit: MESSAGES_PAGE_LIMIT, only: [TOBIN_CHAT] },
    ])
    // Once read, it is not read from its start again.
    mac.syncs.length = 0
    await run()
    expect(mac.syncs).toHaveLength(1)
  })

  test("one that was open at the first read has no history left to read", async () => {
    mac.open = [MIRA_CHAT]
    mac.write(text("m1", AT, "Ladder"))
    await start()()
    expect(mac.syncs.map(({ only }) => only)).toEqual([undefined])
  })

  test("a long history is read in parts, after the new messages, and goes on after a restart", async () => {
    mac.open = [MIRA_CHAT]
    mac.write(text("m1", AT, "First"))
    await start()()
    const long = MESSAGES_PAGE_LIMIT * HISTORY_PAGES_PER_RUN + 3
    mac.write(
      ...Array.from({ length: long }, (_, i) => tobin(`t${i}`, `Note ${i}`)),
      // The cursor passes them with this one, while their conversation is closed.
      text("m2", AT, "Second")
    )
    await start()()
    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    mac.syncs.length = 0
    await start()()
    expect(mac.syncs[0]?.only).toBeUndefined()
    expect(mac.syncs.filter(({ only }) => only !== undefined)).toHaveLength(
      HISTORY_PAGES_PER_RUN
    )
    expect(texts()).toHaveLength(long - 3 + 2)

    mac.syncs.length = 0
    await start()()
    expect(texts()).toHaveLength(long + 2)
    const [resumed] = mac.syncs.filter(({ only }) => only !== undefined)
    expect(resumed?.cursor?.rowid).toBeGreaterThan(long - 10)
  }, 60_000)

  test("one opened while another is being read is read next", async () => {
    mac.open = [MIRA_CHAT]
    mac.write(text("m1", AT, "First"))
    await start()()
    mac.write(
      ...Array.from(
        { length: MESSAGES_PAGE_LIMIT * HISTORY_PAGES_PER_RUN + 1 },
        (_, i) => tobin(`t${i}`, `Note ${i}`)
      ),
      text("g1", AT, "Hall booked", { chat: GROUP_CHAT }),
      text("m2", AT, "Second")
    )
    await start()()
    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    await start()()
    mac.open = [MIRA_CHAT, TOBIN_CHAT, GROUP_CHAT]
    mac.syncs.length = 0
    await start()()
    expect(texts()).toContain("Hall booked")
    expect(mac.syncs.flatMap(({ only }) => (only ? [only] : []))).toEqual([
      [TOBIN_CHAT],
      [GROUP_CHAT],
    ])
  }, 60_000)

  test("a gate that cannot narrow a read leaves the rest of the sync alone", async () => {
    mac.open = [MIRA_CHAT]
    await start()()
    mac.write(text("m1", AT, "Ladder"), tobin("t1", "The boat is sold"))
    const sync: MessagesClient["sync"] = (request) =>
      request.only === undefined
        ? mac.client.sync(request)
        : Promise.reject(new Error("invalid_request"))
    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    await start({ ...mac.client, sync })()
    expect(texts()).toEqual(["Ladder", "The boat is sold"])
    expect(events).toContain("messages_history_failed")
    expect(events).not.toContain("messages_sync_failed")
  })
})

describe("a conversation closed and opened again", () => {
  beforeEach(async () => {
    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    mac.write(
      text("m1", AT, "Ladder"),
      text("m2", AT, "Hammer"),
      text("m3", AT, "Saw"),
      own("mine", AT, { kind: "none" }),
      tobin("t1", "The boat is sold")
    )
    await start()()
  })
  const close = async (): Promise<void> => {
    mac.open = [TOBIN_CHAT]
    await start()()
  }
  const reopen = async (): Promise<void> => {
    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    await start()()
  }

  test("leaves nothing of it while it is closed", async () => {
    await close()
    expect(texts()).toEqual(["The boat is sold"])
    expect(count("message_answers")).toBe(0)
    expect(db.prepare("SELECT chat FROM message_chats").all().length).toBe(1)
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM document_text WHERE body = 'Ladder'"
        )
        .get()
    ).toEqual({ n: 0 })
  })

  test("comes back with the same texts, once, however often", async () => {
    const all = ["Hammer", "Ladder", "Saw", "The boat is sold"]
    await close()
    await reopen()
    expect(texts()).toEqual(all)
    expect(count("message_answers")).toBe(1)
    await start()()
    expect(texts()).toEqual(all)
    await close()
    await reopen()
    expect(texts()).toEqual(all)
    expect(count("message_facts")).toBe(4)
  })

  test("keeps out what the owner deleted or unsent, even if it is served again", async () => {
    mac.deleted.add("m1")
    mac.write(text("m2", AT, { kind: "unsent" }))
    await start()()
    expect(texts()).toEqual(["Saw", "The boat is sold"])
    await close()
    mac.deleted.clear()
    mac.messages = mac.messages.filter(
      ({ content }) => content.kind !== "unsent"
    )
    await reopen()
    expect(texts()).toEqual(["Saw", "The boat is sold"])
  })

  test("a message deleted while it was closed does not come back", async () => {
    await close()
    mac.deleted.add("m3")
    await reopen()
    expect(texts()).toEqual(["Hammer", "Ladder", "The boat is sold"])
  })

  test("an edited text comes back as it is now", async () => {
    mac.write(
      text("m1", AT, "Tall ladder", { editedAt: "2030-03-01T10:05:00Z" })
    )
    await start()()
    await close()
    await reopen()
    expect(texts()).toEqual([
      "Hammer",
      "Saw",
      "Tall ladder",
      "The boat is sold",
    ])
  })

  test("closed between the read and the look for deleted messages, it loses nothing for good", async () => {
    const present: MessagesClient["present"] = (request) => {
      mac.open = [TOBIN_CHAT]
      return mac.client.present(request)
    }
    await start({ ...mac.client, present })()
    expect(texts()).toEqual(["The boat is sold"])
    await reopen()
    expect(texts()).toEqual(["Hammer", "Ladder", "Saw", "The boat is sold"])
  })

  test("opened again between the look for deleted messages and the list, it loses nothing for good", async () => {
    let lists = 0
    const sync: MessagesClient["sync"] = (request) => {
      if (request.limit === 1)
        mac.open = ++lists === 1 ? [TOBIN_CHAT] : [MIRA_CHAT, TOBIN_CHAT]
      return mac.client.sync(request)
    }
    await start({ ...mac.client, sync })()
    expect(lists).toBe(2)
    expect(count("message_removed")).toBe(0)
    await start()()
    expect(texts()).toEqual(["Hammer", "Ladder", "Saw", "The boat is sold"])
  })

  test("closed while its history is read, it starts over when it opens again", async () => {
    await close()
    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    const sync: MessagesClient["sync"] = async (request) => {
      if (request.only !== undefined) mac.open = [TOBIN_CHAT]
      return mac.client.sync(request)
    }
    await start({ ...mac.client, sync })()
    expect(texts()).toEqual(["The boat is sold"])
    await reopen()
    expect(texts()).toHaveLength(4)
  })
})

describe("an installation from before this was kept", () => {
  test("is read from the start once, keeps its ids, and gets back what a closed conversation lost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-history-"))
    const path = join(dir, "eido-data.db")
    const kept = text("m1", AT, "Ladder")
    const lost = text("m2", AT, "Hammer")
    const older = text("m0", AT, "Never read")
    try {
      const old = new Database(path)
      for (const migration of MIGRATIONS.slice(0, 30)) old.exec(migration)
      old.exec("PRAGMA user_version = 30")
      const addDoc = old.prepare(
        `INSERT INTO documents (sha256, source, source_ref, mime, ingested_at)
         VALUES (?, 'messages', ?, 'application/x-eido-message', '2030-03-01T10:01:00.000Z')`
      )
      const addText = old.prepare(
        "INSERT INTO document_text (sha256, body, occurred_at) VALUES (?, ?, ?)"
      )
      const addHead = old.prepare(
        "INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES ('messages', ?, ?, '')"
      )
      for (const [message, body] of [
        [kept, "Ladder"],
        [lost, ""],
      ] as const) {
        const sha256 = messageDigest(message)
        addDoc.run(sha256, message.guid)
        addText.run(sha256, body, body === "" ? null : AT)
        addHead.run(message.guid, body === "" ? null : sha256)
      }
      old
        .prepare(
          `INSERT INTO message_facts (sha256, guid, chat, service, sender, from_me, attachments_json)
           VALUES (?, 'm1', ?, 'iMessage', '', 0, '[]')`
        )
        .run(messageDigest(kept), MIRA_CHAT)
      old.exec(
        `INSERT INTO cursors VALUES ('messages', 'messages', '{"rowid":3,"changedAt":"0"}', NULL, '')`
      )
      old.close()

      db = openIndex(path)
      mac.open = [MIRA_CHAT]
      mac.write(older, kept, lost)
      await start()()
      expect(texts()).toEqual(["Hammer", "Ladder", "Never read"])
      expect(
        db
          .prepare("SELECT sha256 FROM document_heads WHERE source_ref = 'm1'")
          .get()
      ).toEqual({ sha256: messageDigest(kept) })
      mac.syncs.length = 0
      await start()()
      expect(mac.syncs.map(({ only }) => only)).toEqual([undefined])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
