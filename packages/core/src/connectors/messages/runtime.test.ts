import type { DatabaseSync } from "node:sqlite"
import type { GateConnectorHealth, GateMessagesSyncPage } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { openIndex } from "../../index/schema"
import { createMessagesSyncRuntime } from "./runtime"
import type { MessagesClient } from "./sync"

const CHAT = "iMessage;-;robin@example.invalid"

function page(guid: string, text: string): GateMessagesSyncPage {
  return {
    conversations: [CHAT],
    messages: [
      {
        rowid: 1,
        guid,
        chat: CHAT,
        service: "iMessage",
        sender: "robin@example.invalid",
        fromMe: false,
        sentAt: "2026-11-03T10:00:00Z",
        content: { kind: "text", text },
        attachments: [],
      },
    ],
    nextCursor: { rowid: 1, changedAt: "0" },
    more: false,
  }
}

const healthy = {
  getConnectorHealth: (): Promise<GateConnectorHealth["connectors"]> =>
    Promise.resolve([
      { name: "messages", health: "healthy", consecutiveFailures: 0 },
    ]),
}

let db: DatabaseSync
beforeEach(() => {
  db = openIndex(":memory:")
})

function harness(
  client: MessagesClient,
  extra: { gate?: typeof healthy; now?: () => number } = {}
) {
  const logs: { event: string; fields?: Readonly<Record<string, string>> }[] =
    []
  let committed = 0
  const ended: string[] = []
  const run = createMessagesSyncRuntime({
    db,
    gate: extra.gate ?? { ...healthy },
    client,
    entities: { getDefaultEntityId: () => Promise.resolve(null) },
    onBatchCommitted: () => {
      committed++
    },
    log: (event, fields) => logs.push({ event, ...(fields ? { fields } : {}) }),
    syncStatus: {
      synced: (name) => ended.push(`${name} synced`),
      failed: (name) => ended.push(`${name} failed`),
      idle: (name) => ended.push(`${name} idle`),
    },
    presentIntervalMs: 1000,
    ...(extra.now ? { now: extra.now } : {}),
  })
  return { run, logs, ended, committed: () => committed }
}

describe("createMessagesSyncRuntime", () => {
  test("syncs, sweeps on the first run, logs counts and signals the commit", async () => {
    const presents: string[][] = []
    const client: MessagesClient = {
      sync: () => Promise.resolve(page("g-1", "Pick up the parcel")),
      present: (req) => {
        presents.push([...req.guids])
        return Promise.resolve({ present: [] })
      },
    }
    const h = harness(client)
    await h.run()
    expect(presents).toEqual([["g-1"]])
    expect(h.logs).toEqual([
      { event: "messages_synced", fields: { ingested: "1", removed: "1" } },
    ])
    expect(h.committed()).toBe(1)
  })

  test("tells how each run went: held back by the gate, read, or failed", async () => {
    let answers = true
    const client: MessagesClient = {
      sync: () =>
        answers
          ? Promise.resolve(page("g-1", "Unchanged"))
          : Promise.reject(new Error("the reader is away")),
      present: (req) => Promise.resolve({ present: [...req.guids] }),
    }
    let connectors: GateConnectorHealth["connectors"] = []
    const h = harness(client, {
      gate: { getConnectorHealth: () => Promise.resolve(connectors) },
    })
    await h.run()
    connectors = await healthy.getConnectorHealth()
    await h.run()
    answers = false
    await h.run()
    expect(h.ended).toEqual([
      "messages idle",
      "messages synced",
      "messages failed",
    ])
  })

  test("forgets which conversation a day long gone was of, and not one gone lately", async () => {
    const client: MessagesClient = {
      sync: () => Promise.resolve(page("g-1", "Pick up the parcel")),
      present: () => Promise.resolve({ present: [] }),
    }
    const days = () =>
      db
        .prepare("SELECT key FROM item_changes")
        .all()
        .map((row) => row["key"])
    let clock = Date.parse("2026-11-04T10:00:00Z")
    const h = harness(client, { now: () => clock })
    await h.run()
    expect(days()).toEqual([`2026-11-03 ${CHAT}`])
    clock = Date.parse("2027-03-01T10:00:00Z")
    await h.run()
    expect(days()).toEqual([])
  })

  test("sweeps again only once the interval has passed", async () => {
    let clock = 0
    let sweeps = 0
    const client: MessagesClient = {
      sync: () => Promise.resolve(page("g-1", "Unchanged")),
      present: (req) => {
        sweeps++
        return Promise.resolve({ present: [...req.guids] })
      },
    }
    const h = harness(client, { now: () => clock })
    await h.run()
    clock = 999
    await h.run()
    expect(sweeps).toBe(1)
    clock = 1000
    await h.run()
    expect(sweeps).toBe(2)
  })

  test("a run that changes nothing logs nothing and signals nothing", async () => {
    const client: MessagesClient = {
      sync: () => Promise.resolve(page("g-1", "Same text")),
      present: (req) => Promise.resolve({ present: [...req.guids] }),
    }
    const h = harness(client)
    await h.run()
    await h.run()
    expect(h.logs).toHaveLength(1)
    expect(h.committed()).toBe(1)
  })

  test("a connector the gate holds open is not read", async () => {
    let reads = 0
    const client: MessagesClient = {
      sync: () => {
        reads++
        return Promise.resolve(page("g-1", "Never read"))
      },
      present: () => Promise.resolve({ present: [] }),
    }
    const open = {
      getConnectorHealth: (): Promise<GateConnectorHealth["connectors"]> =>
        Promise.resolve([
          {
            name: "messages",
            health: "open",
            consecutiveFailures: 5,
            nextAttemptAt: "2099-01-01T00:00:00.000Z",
          },
        ]),
    }
    const h = harness(client, { gate: open })
    await h.run()
    expect(reads).toBe(0)
    expect(h.logs).toEqual([])
  })

  test("a failure logs a fixed reason, never the error text", async () => {
    const client: MessagesClient = {
      sync: () => Promise.reject(new Error("text of a private message")),
      present: () => Promise.resolve({ present: [] }),
    }
    const h = harness(client)
    await h.run()
    expect(h.logs).toEqual([
      { event: "messages_sync_failed", fields: { reason: "run_failed" } },
    ])
    expect(h.committed()).toBe(0)
  })

  test("overlapping calls share one run", async () => {
    let syncs = 0
    let release: (() => void) | undefined
    const client: MessagesClient = {
      sync: async () => {
        syncs++
        if (syncs === 1)
          await new Promise<void>((resolve) => {
            release = resolve
          })
        return page("g-1", "Slow")
      },
      present: (req) => Promise.resolve({ present: [...req.guids] }),
    }
    const h = harness(client)
    const first = h.run()
    const second = h.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    release?.()
    await Promise.all([first, second])
    expect(syncs).toBe(1)
    await h.run()
    expect(syncs).toBe(2)
  })
})
