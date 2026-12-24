import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import {
  validateCoreApiMailArchiveResponse,
  validateCoreApiMailList,
  validateCoreApiMailThread,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { ledgerFixture, sha } from "../ledger/ledger.test-support"
import { letters, ME, NOW, owed, OWNER } from "../mail/mail.test-support"
import { fakeGate } from "../propose/propose.test-support"
import type { GateAnswer } from "../propose/propose.test-support"
import { createApiHandler } from "./handler"
import type { MailDeps } from "./mail-route"

const ADA = "ada@example.invalid"
const NEWS = "news@example.invalid"

let fixture: LedgerFixture
let db: DatabaseSync
let opened: string[]

beforeEach(async () => {
  fixture = await ledgerFixture()
  db = fixture.db
  opened = []
})
afterEach(() => db.close())

type Gate = MailDeps["gate"]

async function call(
  method: string,
  path: string,
  options: { body?: unknown; gate?: Gate; liveWaitMs?: number } = {}
): Promise<{ status: number; body: unknown }> {
  const handle = createApiHandler({
    profile: fixture.profile,
    allowedHosts: ["core.test"],
    basePath: "/api/core",
    now: () => NOW,
    documents: {
      db,
      accessAudit: {
        recordDocumentOpen: ({ documentSha256 }) => {
          opened.push(documentSha256)
          return Promise.resolve()
        },
      },
    },
    mail: {
      db,
      owner: () => OWNER,
      gate: options.gate ?? fakeGate(),
      ...(options.liveWaitMs === undefined
        ? {}
        : { liveWaitMs: options.liveWaitMs }),
    },
  })
  const response = await handle(
    new Request(`http://core.test/api/core${path}`, {
      method,
      ...(options.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(options.body),
          }),
    })
  )
  const body: unknown = await response.json()
  return { status: response.status, body }
}

const store = (list: Parameters<typeof letters>[2]): void =>
  letters(db, fixture.property.id, list)

describe("GET /mail", () => {
  const storeDraft = (
    key: string,
    obligation: number,
    intent: string
  ): void => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS reply_drafts (thread_key TEXT PRIMARY KEY, obligation_id INTEGER NOT NULL, intent_id TEXT NOT NULL, created_at TEXT NOT NULL)"
    )
    db.prepare("INSERT INTO reply_drafts VALUES (?, ?, ?, ?)").run(
      key,
      obligation,
      intent,
      NOW.toISOString()
    )
  }
  const pending = (id: string): ReturnType<Gate["status"]> =>
    Promise.resolve({
      id,
      kind: "email.reply",
      tier: "approval",
      state: "pending",
      edited_from: null,
      discarded: false,
    })

  test("names each thread's live intent, asking only for threads that have one", async () => {
    store([
      { id: "a", from: ADA, day: "2030-02-01" },
      { id: "b", from: ADA, day: "2030-02-02" },
    ])
    storeDraft("key-a", await owed(db, fixture.property.id, "a"), "int_1")
    await owed(db, fixture.property.id, "b")
    const status = vi.fn<Gate["status"]>(pending)
    const { body } = await call("GET", "/mail", {
      gate: { ...fakeGate(), status },
    })
    expect(validateCoreApiMailList(body).ok).toBe(true)
    const { needsReply } = body as {
      needsReply: { row: { documentId: string }; live: unknown }[]
    }
    expect(
      new Map(needsReply.map(({ row, live }) => [row.documentId, live]))
    ).toEqual(
      new Map([
        [
          sha("a"),
          {
            intentId: "int_1",
            kind: "email.reply",
            tier: "approval",
            state: "pending",
          },
        ],
        [sha("b"), null],
      ])
    )
    expect(status.mock.calls).toEqual([["int_1"]])
  })

  test("a gate that does not answer never holds up the list", async () => {
    store([
      { id: "slow", from: ADA },
      { id: "fast", from: ADA },
    ])
    storeDraft("key-slow", await owed(db, fixture.property.id, "slow"), "int_1")
    storeDraft("key-fast", await owed(db, fixture.property.id, "fast"), "int_2")
    const { status, body } = await call("GET", "/mail", {
      liveWaitMs: 20,
      gate: {
        ...fakeGate(),
        status: (id) =>
          id === "int_1" ? new Promise(() => undefined) : pending(id),
      },
    })
    expect(status).toBe(200)
    const { needsReply } = body as {
      needsReply: { row: { documentId: string }; live: unknown }[]
    }
    expect(
      new Map(needsReply.map(({ row, live }) => [row.documentId, live]))
    ).toEqual(
      new Map([
        [sha("slow"), null],
        [sha("fast"), expect.objectContaining({ intentId: "int_2" })],
      ])
    )
  })

  test("days are the owner's, from the profile's time zone", async () => {
    await fixture.profile.updateProfile({
      displayName: "Bram Oster",
      timezone: "Pacific/Auckland",
    })
    // It is already 2 March there.
    expect((await call("GET", "/mail")).body).toMatchObject({
      since: "2030-01-31",
    })
  })

  test("a wrong filter is refused by name", async () => {
    expect(await call("GET", "/mail?from=soon")).toMatchObject({
      status: 422,
      body: { error: { code: "invalid", fields: [{ field: "from" }] } },
    })
  })
})

test("GET /mail/count counts threads, not obligations", async () => {
  store([
    { id: "a-1", from: ADA, thread: "a" },
    { id: "a-2", from: ADA, thread: "a" },
    { id: "b", from: ADA },
  ])
  for (const id of ["a-1", "a-2", "b"]) await owed(db, fixture.property.id, id)
  expect(await call("GET", "/mail/count")).toEqual({
    status: 200,
    body: { needsReply: 2 },
  })
})

describe("GET /mail/thread", () => {
  test("serves the thread and records which document was opened", async () => {
    store([{ id: "a", from: ADA, body: "Lorem" }])
    const { status, body } = await call("GET", `/mail/thread?doc=${sha("a")}`)
    expect(status).toBe(200)
    expect(validateCoreApiMailThread(body).ok).toBe(true)
    expect(body).toMatchObject({ messages: [{ text: "Lorem" }] })
    expect(opened).toEqual([sha("a")])
  })

  test.each([
    ["", 422],
    ["?doc=ABC", 422],
    [`?doc=${"0".repeat(64)}`, 404],
  ])("%s answers %i and records nothing", async (query, status) => {
    expect((await call("GET", `/mail/thread${query}`)).status).toBe(status)
    expect(opened).toEqual([])
  })
})

describe("PUT /mail/senders", () => {
  const mark = (address: string, notImportant = true) =>
    call("PUT", "/mail/senders", { body: { address, notImportant } })

  test("marks and clears a sender", async () => {
    store([{ id: "a", from: ADA }])
    await owed(db, fixture.property.id, "a", ADA)
    expect(await mark("Ada@Example.invalid")).toEqual({
      status: 200,
      body: { address: ADA, notImportant: true, dismissed: 1 },
    })
    expect((await call("GET", "/mail")).body).toMatchObject({
      needsReply: [],
      people: [],
      notImportant: [{ address: ADA }],
    })
    expect((await mark(ADA, false)).body).toEqual({
      address: ADA,
      notImportant: false,
      dismissed: 0,
    })
    expect((await call("GET", "/mail")).body).toMatchObject({
      people: [{ sender: { address: ADA } }],
      notImportant: [],
    })
  })

  test.each([" ", ME, "ME@example.invalid"])("refuses %j", async (address) => {
    expect(await mark(address)).toMatchObject({
      status: 422,
      body: { error: { fields: [{ field: "address" }] } },
    })
  })

  test("refuses a body without the mark", async () => {
    expect(
      (await call("PUT", "/mail/senders", { body: { address: ADA } })).status
    ).toBe(422)
  })
})

describe("POST /mail/archive", () => {
  const archive = (address: string, gate: Gate = fakeGate()) =>
    call("POST", "/mail/archive", { body: { address }, gate })

  test("proposes one archive of the sender's inbox mail that the owner must sign", async () => {
    store([
      { id: "new", from: NEWS, inbox: "read" },
      { id: "old", from: NEWS, inbox: "read", day: "2030-01-01" },
      { id: "gone", from: NEWS },
      { id: "proton", from: NEWS, source: "proton", inbox: "read" },
      { id: "other", from: ADA, inbox: "read" },
    ])
    const gate = fakeGate()
    const { status, body } = await archive(NEWS, gate)
    expect(status).toBe(201)
    expect(validateCoreApiMailArchiveResponse(body).ok).toBe(true)
    expect(body).toEqual({
      intentId: "int_1",
      tier: "approval",
      state: "pending",
      covered: 2,
      left: 0,
    })
    expect(gate.proposals).toEqual([
      {
        intent: {
          kind: "email.archive",
          args: { messageIds: ["new", "old"] },
          connector: "gmail",
        },
        origin: "reactive",
        // Without it the gate runs an archive on the auto tier, with no signature.
        sensitivity: "sensitive",
        sources: {
          contextPackId: expect.any(String) as string,
          documentIds: [sha("new"), sha("old")],
        },
      },
    ])
  })

  test("answers not_found when there is nothing to archive, and proposes nothing", async () => {
    store([
      { id: "p", from: NEWS, source: "proton", inbox: "read" },
      { id: "mine", from: ME, to: [ADA], inbox: "read" },
    ])
    for (const address of [NEWS, ME]) {
      const gate = fakeGate()
      expect(await archive(address, gate)).toMatchObject({
        status: 404,
        body: { error: { code: "not_found" } },
      })
      expect(gate.proposals).toEqual([])
    }
  })

  test.each<[string, GateAnswer]>([
    [
      "connector_paused",
      {
        id: "int_1",
        tier: "forbidden",
        state: "rejected",
        reason: "connector_disabled",
      },
    ],
    ["gate_refused", { id: "int_1", tier: "forbidden", state: "rejected" }],
    ["gate_refused", new GateRequestError(422, "invalid_payload", "refused")],
  ])("answers %s when the gate says so", async (code, answer) => {
    store([{ id: "a", from: NEWS, inbox: "read" }])
    expect(await archive(NEWS, fakeGate([answer]))).toMatchObject({
      body: { error: { code } },
    })
  })

  test("a gate that cannot be reached is an error, not a refusal", async () => {
    store([{ id: "a", from: NEWS, inbox: "read" }])
    const gate: Gate = {
      ...fakeGate(),
      propose: () => Promise.reject(new Error("connect ENOENT")),
    }
    expect((await archive(NEWS, gate)).status).toBe(500)
  })

  test("refuses a body that names messages", async () => {
    expect(
      (
        await call("POST", "/mail/archive", {
          body: { address: NEWS, messageIds: ["a"] },
        })
      ).status
    ).toBe(422)
  })
})

test.each([
  ["POST", "/mail"],
  ["POST", "/mail/count"],
  ["POST", "/mail/thread"],
  ["GET", "/mail/senders"],
  ["GET", "/mail/archive"],
])("%s %s is not allowed", async (method, path) => {
  expect((await call(method, path)).status).toBe(405)
})
