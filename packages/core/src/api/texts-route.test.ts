import type { DatabaseSync } from "node:sqlite"
import type { IntentClient } from "@eido/gate"
import type { CoreApiTextsWaiting } from "@eido/schemas"
import {
  validateCoreApiTextsClearResponse,
  validateCoreApiTextsWaiting,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  nameMira,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { syncTextObligations } from "../obligations/texts"
import { prepareReplies } from "../prepared/prepare"
import { NOW, depsFor, scriptedModel } from "../prepared/prepared.test-support"
import { fakeGate } from "../propose/propose.test-support"
import { permissionsFor } from "./caller-role"
import { createApiHandler } from "./handler"

let fixture: LedgerFixture
let db: DatabaseSync
let changes: number
let gate: Pick<IntentClient, "status">
beforeEach(async () => {
  fixture = await ledgerFixture()
  db = fixture.db
  changes = 0
  gate = fakeGate()
})
afterEach(() => db.close())

const rules = {
  ownerName: "Bram Oster",
  timezone: "Etc/UTC",
  excludeSenders: [],
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  prepares = true
): Promise<{ status: number; body: unknown }> {
  const handle = createApiHandler({
    profile: fixture.profile,
    allowedHosts: ["core.test"],
    now: () => NOW,
    texts: {
      db,
      rules: () => Promise.resolve(rules),
      prepares,
      gate,
      liveWaitMs: 20,
      changed: () => {
        changes++
      },
    },
  })
  const response = await handle(
    new Request(`http://core.test${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    })
  )
  return { status: response.status, body: await response.json() }
}
const waiting = async (prepares = true): Promise<CoreApiTextsWaiting> => {
  const { status, body } = await call(
    "GET",
    "/texts/waiting",
    undefined,
    prepares
  )
  expect(status).toBe(200)
  const checked = validateCoreApiTextsWaiting(body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}
const restore = (chats: string[]) =>
  call("POST", "/texts/clear", { chats, cleared: false })
/** Clears what the list shows now; a conversation that is not in it is asked for all the same. */
const clear = async (chats: string[]) => {
  const { conversations } = await waiting()
  return call("POST", "/texts/clear", {
    cleared: true,
    chats: chats.map((chat) => ({
      chat,
      seen: conversations.find((row) => row.chat === chat)?.seen ?? {
        at: NOW.toISOString(),
        rowid: 1,
      },
    })),
  })
}

const AT = "2030-03-01T10:00:00Z"
const storeTexts = async (): Promise<void> => {
  await syncTexts(db, fixture.property.id, [
    text("q", AT, "Can you bring the ladder?"),
    text("w", AT, "The hall is booked", { chat: TOBIN_CHAT, sender: TOBIN }),
    text("g", AT, "Bram, the keys are here", {
      chat: GROUP_CHAT,
      sender: TOBIN,
    }),
  ])
  nameMira(db)
  await syncTextObligations(NOW, { db, ...rules })
}
const prepareAll = async (): Promise<void> => {
  const lines = { topic: "Hall booking", summary: ["It is about the hall."] }
  await prepareReplies(
    depsFor(
      db,
      scriptedModel([
        {
          json: {
            ...lines,
            ask: null,
            deadline: null,
            options: [
              { outcome: "Say yes", body: "Sure" },
              { outcome: "Say no", body: "Sorry, no" },
            ],
          },
        },
        { json: lines },
      ])
    ),
    new AbortController().signal
  )
}

describe("GET /texts/waiting", () => {
  test("gives each waiting conversation with its brief, drafts and how it can be answered", async () => {
    await storeTexts()
    await prepareAll()
    const { conversations, total } = await waiting()
    expect(total).toBe(3)
    const brief = {
      topic: "Hall booking",
      summary: ["It is about the hall."],
      outOfDate: false,
      injectionSuspected: false,
    }
    expect(conversations[0]).toEqual({
      chat: MIRA_CHAT,
      documentId: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
      group: false,
      title: null,
      people: [{ handle: MIRA, name: "Mira Holt" }],
      since: "2030-03-01T10:00:00.000Z",
      newestAt: "2030-03-01T10:00:00.000Z",
      seen: { at: "2030-03-01T10:00:00.000Z", rowid: 1 },
      unanswered: 1,
      asks: true,
      brief,
      preparation: "ready",
      obligationId: 1,
      drafts: 2,
      copyOnly: null,
      live: null,
    })
    expect(
      conversations.slice(1).map((row) => ({
        chat: row.chat,
        brief: row.brief,
        drafts: row.drafts,
        obligationId: row.obligationId,
        copyOnly: row.copyOnly,
      }))
    ).toEqual(
      expect.arrayContaining([
        {
          chat: TOBIN_CHAT,
          brief,
          drafts: 0,
          obligationId: null,
          copyOnly: null,
        },
        {
          chat: GROUP_CHAT,
          brief,
          drafts: 0,
          obligationId: null,
          copyOnly: "group",
        },
      ])
    )
  })

  test("names the reply each conversation has in the gate, owed or not", async () => {
    await storeTexts()
    const keep = db.prepare(
      `INSERT INTO reply_drafts (thread_key, chat, obligation_id, intent_id, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    const drafts = [
      [MIRA_CHAT, 1, "int_owed"],
      [TOBIN_CHAT, null, "int_free"],
      [GROUP_CHAT, null, "int_stuck"],
    ] as const
    for (const [chat, obligation, intent] of drafts)
      keep.run(
        JSON.stringify(["messages", fixture.property.id, `messages:${chat}`]),
        chat,
        obligation,
        intent,
        NOW.toISOString()
      )
    gate = {
      status: (id) =>
        id === "int_stuck"
          ? new Promise(() => undefined)
          : Promise.resolve({
              id,
              kind: "messages.send",
              tier: "approval",
              state: id === "int_free" ? "executed" : "pending",
              edited_from: null,
              discarded: false,
            }),
    }
    const live = (intentId: string, state: string) => ({
      intentId,
      kind: "messages.send",
      tier: "approval",
      state,
    })
    const { conversations } = await waiting()
    expect(new Map(conversations.map((row) => [row.chat, row.live]))).toEqual(
      new Map([
        [MIRA_CHAT, live("int_owed", "pending")],
        // Sent, and not synced back yet.
        [TOBIN_CHAT, live("int_free", "executed")],
        [GROUP_CHAT, null],
      ])
    )
  })

  test("says that nothing is prepared without a local model", async () => {
    await storeTexts()
    const states = ({ conversations }: CoreApiTextsWaiting) => [
      ...new Set(conversations.map(({ preparation }) => preparation)),
    ]
    expect(states(await waiting())).toEqual(["preparing"])
    expect(states(await waiting(false))).toEqual([null])
  })
})

describe("POST /texts/clear", () => {
  test("clears many at once, and undoes it", async () => {
    await storeTexts()
    const all = [MIRA_CHAT, TOBIN_CHAT, GROUP_CHAT]
    const cleared = await clear([...all, "SMS;-;+15555550166"])
    expect(cleared).toEqual({
      status: 200,
      body: { chats: all, cleared: true },
    })
    expect(validateCoreApiTextsClearResponse(cleared.body).ok).toBe(true)
    expect((await waiting()).total).toBe(0)

    expect((await restore([MIRA_CHAT])).body).toEqual({
      chats: [MIRA_CHAT],
      cleared: false,
    })
    expect((await waiting()).conversations).toMatchObject([
      { chat: MIRA_CHAT, obligationId: 1 },
    ])
    expect(changes).toBe(2)
  })

  test("a reply that was answered meanwhile is closed in the same answer", async () => {
    await storeTexts()
    await clear([MIRA_CHAT])
    const answer = {
      ...text("mine", "2030-03-01T11:00:00Z", "Yes"),
      fromMe: true,
    }
    delete answer.sender
    await syncTexts(db, fixture.property.id, [answer])
    await restore([MIRA_CHAT])
    expect(db.prepare("SELECT status FROM obligations").all()).toEqual([
      { status: "done" },
    ])
  })

  test.each<[string, unknown]>([
    ["no conversation", { chats: [], cleared: true }],
    [
      "more than 200",
      { chats: Array.from({ length: 201 }, (_, i) => `c${i}`), cleared: false },
    ],
    ["no mark", { chats: [MIRA_CHAT] }],
    ["a clear without what was seen", { chats: [MIRA_CHAT], cleared: true }],
  ])("refuses %s", async (_name, body) => {
    expect((await call("POST", "/texts/clear", body)).status).toBe(422)
    expect(changes).toBe(0)
  })

  test.each([
    ["POST", "/texts/clear"],
    ["GET", "/texts/waiting"],
  ])(
    "%s %s needs the permission that closing an owed reply needs",
    (method, path) => {
      expect(permissionsFor(method, path)).toEqual(["obligation:resolve"])
    }
  )

  test.each([
    ["POST", "/texts/waiting"],
    ["GET", "/texts/clear"],
  ])("%s %s is not allowed", async (method, path) => {
    expect((await call(method, path)).status).toBe(405)
  })
})
