import type { DatabaseSync } from "node:sqlite"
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
import { permissionsFor } from "./caller-role"
import { createApiHandler } from "./handler"

let fixture: LedgerFixture
let db: DatabaseSync
let changes: number
beforeEach(async () => {
  fixture = await ledgerFixture()
  db = fixture.db
  changes = 0
})
afterEach(() => db.close())

const rules = { ownerName: "Bram Oster", excludeSenders: [] }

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
const clear = (chats: string[], cleared: boolean) =>
  call("POST", "/texts/clear", { chats, cleared })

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
      unanswered: 1,
      asks: true,
      brief,
      preparation: "ready",
      obligationId: 1,
      drafts: 2,
      copyOnly: null,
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
    const cleared = await clear([...all, "SMS;-;+15555550166"], true)
    expect(cleared).toEqual({
      status: 200,
      body: { chats: all, cleared: true },
    })
    expect(validateCoreApiTextsClearResponse(cleared.body).ok).toBe(true)
    expect((await waiting()).total).toBe(0)

    expect((await clear([MIRA_CHAT], false)).body).toEqual({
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
    await clear([MIRA_CHAT], true)
    const answer = {
      ...text("mine", "2030-03-01T11:00:00Z", "Yes"),
      fromMe: true,
    }
    delete answer.sender
    await syncTexts(db, fixture.property.id, [answer])
    await clear([MIRA_CHAT], false)
    expect(db.prepare("SELECT status FROM obligations").all()).toEqual([
      { status: "done" },
    ])
  })

  test.each<[string, unknown]>([
    ["no conversation", { chats: [], cleared: true }],
    [
      "more than 200",
      { chats: Array.from({ length: 201 }, (_, i) => `c${i}`), cleared: true },
    ],
    ["no mark", { chats: [MIRA_CHAT] }],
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
