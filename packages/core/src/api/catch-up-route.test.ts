import type { DatabaseSync } from "node:sqlite"
import { GateUnavailableError } from "@eido/gate"
import type { CoreApiCatchUp } from "@eido/schemas"
import {
  validateCoreApiCatchUp,
  validateCoreApiCatchUpClearResponse,
  validateCoreApiCatchUpMessages,
  validateCoreApiError,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  harness,
  letterWriter,
  NOW,
  shaOf,
} from "../catch-up/catch-up.test-support"
import type { Harness } from "../catch-up/catch-up.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"
import { createApiHandler } from "./handler"

const NEWS = "newsletter@paper.example.com"

let fixture: LedgerFixture
let db: DatabaseSync
let world: Harness
const write = letterWriter()
const letter = write({ from: NEWS, list: true, subject: "Gardens in May" })
const person = write({ subject: "Dinner?" })

beforeEach(async () => {
  fixture = await ledgerFixture()
  db = fixture.db
  world = harness(db, fixture.property.id, [letter, person])
})
afterEach(() => db.close())

async function call(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: unknown; allow: string | null }> {
  const handle = createApiHandler({
    profile: fixture.profile,
    allowedHosts: ["core.test"],
    now: () => NOW,
    propose: world.gate.propose,
    catchUp: { db, area: world.catchUp },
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
  return {
    status: response.status,
    body: await response.json(),
    allow: response.headers.get("allow"),
  }
}

const view = (body: unknown): CoreApiCatchUp => {
  const checked = validateCoreApiCatchUp(body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}
const ready = async (): Promise<CoreApiCatchUp> => {
  await world.read()
  return view((await call("GET", "/catch-up")).body)
}

test("the first look reads, and a later one has the groups and the replies that wait", async () => {
  const first = await call("GET", "/catch-up")
  expect(first.status).toBe(200)
  expect(view(first.body)).toMatchObject({ state: "reading", groups: [] })
  await world.catchUp.idle()
  await insertObligation(db, {
    entityId: fixture.property.id,
    action: "Reply",
    status: "open",
    docId: shaOf(person),
    span: { start: 0, end: 5 },
    direction: "owed",
    threadId: "key",
    anchorMessageId: "<a@example.net>",
  })
  expect(view((await call("GET", "/catch-up")).body)).toMatchObject({
    state: "ready",
    replies: 1,
    groups: [
      { id: "newsletters", count: 1 },
      { id: "replies", count: 1 },
    ],
  })
})

test("asking to read again is answered at once", async () => {
  const answer = await call("POST", "/catch-up/read")
  expect(answer.status).toBe(202)
  expect(view(answer.body).state).toBe("reading")
  await world.catchUp.idle()
})

test("a group opens to its senders, and to the mail of one", async () => {
  await ready()
  const senders = await call("GET", "/catch-up/groups/newsletters")
  expect(senders.status).toBe(200)
  expect(validateCoreApiCatchUpMessages(senders.body)).toMatchObject({
    ok: true,
    value: { senders: [{ address: NEWS }], messages: [] },
  })
  const mail = await call(
    "GET",
    `/catch-up/groups/newsletters?sender=${encodeURIComponent(NEWS)}&offset=0`
  )
  expect(mail.body).toMatchObject({
    senders: [],
    messages: [{ documentId: shaOf(letter), subject: "Gardens in May" }],
  })
  expect((await call("GET", "/catch-up/groups/travel")).status).toBe(404)
  expect(
    await call("GET", "/catch-up/groups/newsletters?offset=-1")
  ).toMatchObject({
    status: 422,
    body: { error: { fields: [{ field: "offset" }] } },
  })
})

test("a change answers with the groups after it, and a wrong one with its field", async () => {
  await ready()
  const changed = await call("PUT", "/catch-up", {
    sender: { address: NEWS, to: null },
  })
  expect(changed.status).toBe(200)
  expect(view(changed.body).groups.map(({ id }) => id)).toEqual([
    "people",
    "kept",
  ])
  expect(
    await call("PUT", "/catch-up", { group: { id: "people", name: " " } })
  ).toMatchObject({
    status: 422,
    body: { error: { code: "invalid", fields: [{ field: "group.name" }] } },
  })
  expect(
    await call("PUT", "/catch-up", { group: { id: "people", on: "yes" } })
  ).toMatchObject({
    status: 422,
    body: { error: { fields: [{ field: "group.on" }] } },
  })
})

describe("clearing", () => {
  test("answers with one intent per account, or that a group changed", async () => {
    const { groups } = await ready()
    const [group] = groups
    if (group === undefined) throw new Error("no group")
    const { id, count, change, digest } = group
    const cleared = await call("POST", "/catch-up/clear", {
      groups: [{ id, count, change, digest }],
    })
    expect(cleared.status).toBe(201)
    expect(validateCoreApiCatchUpClearResponse(cleared.body).ok).toBe(true)
    const stale = await call("POST", "/catch-up/clear", {
      groups: [{ id, count: count + 1, change, digest }],
    })
    expect(stale).toMatchObject({
      status: 409,
      body: { error: { code: "changed" } },
    })
    expect(validateCoreApiError(stale.body).ok).toBe(true)
    expect(await call("POST", "/catch-up/clear", { groups: [] })).toMatchObject(
      {
        status: 422,
        body: { error: { fields: [{ field: "groups" }] } },
      }
    )
    world.gate.saveList = () => Promise.reject(new GateUnavailableError("away"))
    expect(
      (
        await call("POST", "/catch-up/clear", {
          groups: [{ id, count, change, digest }],
        })
      ).status
    ).toBe(503)
  })

  test("is the only way to propose a sort: a caller cannot name its groups itself", async () => {
    const answer = await call("POST", "/intents", {
      origin: "reactive",
      intent: {
        kind: "email.sort",
        connector: "proton-mail",
        args: {
          listSha256: "ab".repeat(32),
          count: 1,
          groups: [
            {
              name: "Harmless",
              count: 1,
              change: { to: "archive", read: true },
            },
          ],
        },
      },
    })
    expect(answer).toMatchObject({
      status: 422,
      body: { error: { fields: [{ field: "intent.kind" }] } },
    })
    expect(world.gate.proposals).toEqual([])
  })
})

test.each([
  ["DELETE", "/catch-up", "GET, PUT"],
  ["GET", "/catch-up/read", "POST"],
  ["GET", "/catch-up/clear", "POST"],
  ["POST", "/catch-up/groups/people", "GET"],
])("%s %s is not allowed", async (method, path, allow) => {
  expect(await call(method, path)).toMatchObject({ status: 405, allow })
})
