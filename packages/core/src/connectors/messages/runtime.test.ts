import type { DatabaseSync } from "node:sqlite"
import type {
  GateConnectorHealth,
  GateMessagesPeople,
  GateMessagesSyncPage,
} from "@eido/schemas"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { openIndex } from "../../index/schema"
import { peopleReader } from "../../texts/people"
import {
  CHOICE,
  FakeMessages,
  MIRA_CHAT,
  TOBIN_CHAT,
  chatWith,
  text as textFrom,
} from "./messages.test-support"
import { createMessagesSyncRuntime } from "./runtime"
import type { MessagesClient } from "./sync"

const CHAT = "iMessage;-;robin@example.invalid"

function page(guid: string, text: string): GateMessagesSyncPage {
  return {
    choice: CHOICE,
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

const nobody: MessagesClient["people"] = () =>
  Promise.resolve({ names: "known", people: [] })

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
      people: nobody,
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
      people: nobody,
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

  test("invariant: says which choice the texts are of only after a whole sync under it", async () => {
    const mac = new FakeMessages()
    mac.open = [MIRA_CHAT, TOBIN_CHAT]
    mac.write(textFrom("m1", "2030-01-10T09:00:00.000Z", "Hi"))
    let up = true
    let pages = 0
    const told: (string | undefined)[] = []
    const run = createMessagesSyncRuntime({
      db,
      gate: healthy,
      client: {
        ...mac.client,
        sync: async (request) => {
          if (!up) throw new Error("away")
          const answer = await mac.client.sync(request)
          pages += 1
          // The first page under another choice says that there is more, and then the reader goes.
          if (mac.choice === CHOICE || pages > 1) return answer
          up = false
          return { ...answer, more: true }
        },
      },
      entities: { getDefaultEntityId: () => Promise.resolve(null) },
      onChoice: (choice) => told.push(choice),
      log: () => undefined,
    })
    await run()
    await run()
    expect(told).toEqual([CHOICE])
    // The owner closes one while the reader is away: nothing new is said.
    mac.open = [TOBIN_CHAT]
    mac.choice = "b".repeat(64)
    up = false
    await run()
    expect(told).toEqual([CHOICE])
    up = true
    pages = 0
    await run()
    expect(told).toEqual([CHOICE, undefined])
    up = true
    await run()
    expect(told).toEqual([CHOICE, undefined, mac.choice])
  })

  test("forgets which conversation a day long gone was of, and not one gone lately", async () => {
    const client: MessagesClient = {
      people: nobody,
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
      people: nobody,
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
      people: nobody,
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
      people: nobody,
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
      people: nobody,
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

  test.each<[string, MessagesClient]>([
    [
      "the next page",
      {
        people: nobody,
        sync: ({ cursor }) =>
          cursor === null
            ? Promise.resolve({ ...page("g-1", "Hello"), more: true })
            : Promise.reject(new Error("the reader went away")),
        present: () => Promise.resolve({ present: ["g-1"] }),
      },
    ],
    [
      "the look for deleted messages",
      {
        people: nobody,
        sync: () => Promise.resolve(page("g-1", "Hello")),
        present: () => Promise.reject(new Error("the reader went away")),
      },
    ],
  ])(
    "what was committed before %s failed is still signalled",
    async (_step, client) => {
      const h = harness(client)
      await h.run()
      expect(h.logs).toEqual([
        { event: "messages_sync_failed", fields: { reason: "run_failed" } },
        {
          event: "messages_synced",
          fields: { ingested: "1", removed: "0" },
        },
      ])
      expect(h.committed()).toBe(1)
    }
  )

  test("a page of history counts when the next one fails", async () => {
    const opened = "iMessage;-;kai@example.invalid"
    let failing = false
    const client: MessagesClient = {
      people: nobody,
      sync: ({ cursor, only }) => {
        if (only === undefined)
          return Promise.resolve({
            ...page("g-1", "Hello"),
            conversations: failing ? [CHAT, opened] : [CHAT],
          })
        if (cursor !== null)
          return Promise.reject(new Error("the reader went away"))
        const [message] = page("g-0", "An older one").messages
        return Promise.resolve({
          choice: CHOICE,
          conversations: [CHAT, opened],
          messages: message === undefined ? [] : [{ ...message, chat: opened }],
          nextCursor: { rowid: 1, changedAt: "0" },
          more: true,
        })
      },
      present: ({ guids }) => Promise.resolve({ present: guids }),
    }
    const h = harness(client)
    await h.run()
    failing = true
    await h.run()
    expect(h.logs.slice(1)).toEqual([
      { event: "messages_history_failed", fields: { reason: "read_failed" } },
      { event: "messages_synced", fields: { ingested: "1", removed: "0" } },
    ])
    expect(h.committed()).toBe(2)
  })

  test("overlapping calls share one run", async () => {
    let syncs = 0
    let release: (() => void) | undefined
    const client: MessagesClient = {
      people: nobody,
      sync: async ({ limit }) => {
        // The sweep only looks at what is open.
        if (limit === 1) return page("g-1", "Slow")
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
    await vi.waitFor(() => expect(release).toBeDefined())
    release?.()
    await Promise.all([first, second])
    expect(syncs).toBe(1)
    await h.run()
    expect(syncs).toBe(2)
  })

  describe("names", () => {
    const ROBIN = "robin@example.invalid"
    const named = (name: string): GateMessagesPeople => ({
      names: "known",
      people: [chatWith(CHAT, { [ROBIN]: name })],
    })
    const nameNow = (): string | null | undefined =>
      peopleReader(db)(CHAT)?.people[0]?.name

    test("are read when a conversation shows up, and again once the interval has passed", async () => {
      let clock = 0
      let asked = 0
      const client: MessagesClient = {
        sync: () => Promise.resolve(page("g-1", "Same text")),
        present: (req) => Promise.resolve({ present: [...req.guids] }),
        people: () => {
          asked++
          return Promise.resolve(named(asked === 1 ? "Robin" : "Robin Vale"))
        },
      }
      const h = harness(client, { now: () => clock })
      await h.run()
      expect(nameNow()).toBe("Robin")
      clock = 14 * 60_000
      await h.run()
      expect(asked).toBe(1)
      clock = 15 * 60_000
      await h.run()
      expect(nameNow()).toBe("Robin Vale")
      expect(h.logs.at(-1)).toEqual({
        event: "messages_synced",
        fields: { ingested: "0", removed: "0", named: "1" },
      })
      expect(h.committed()).toBe(2)
    })

    test("an older gate without them leaves the sync alone, and is not asked every minute", async () => {
      let clock = 0
      let asked = 0
      const client: MessagesClient = {
        sync: () => Promise.resolve(page("g-1", "Stored anyway")),
        present: (req) => Promise.resolve({ present: [...req.guids] }),
        people: () => {
          asked++
          return Promise.reject(new Error("not_found"))
        },
      }
      const h = harness(client, { now: () => clock })
      await h.run()
      clock = 60_000
      await h.run()
      expect(asked).toBe(1)
      expect(h.logs).toEqual([
        { event: "messages_people_failed", fields: { reason: "read_failed" } },
        { event: "messages_synced", fields: { ingested: "1", removed: "0" } },
      ])
    })
  })
})
