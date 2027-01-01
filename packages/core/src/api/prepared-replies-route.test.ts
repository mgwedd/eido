import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { validateCoreApiPreparedReplies } from "@eido/schemas"
import type { CoreApiPreparedReplies } from "@eido/schemas"
import {
  MIRA,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { mail, sha } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { syncTextObligations } from "../obligations/texts"
import { prepareReplies } from "../prepared/prepare"
import {
  PLAIN_REPLY,
  depsFor,
  owe,
  scriptedModel,
} from "../prepared/prepared.test-support"
import type { ProfileStore } from "../profile/store"
import { createApiHandler } from "./handler"

let db: DatabaseSync
let profile: ProfileStore
let entityId: string
beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  profile = fixture.profile
  entityId = fixture.property.id
})
afterEach(() => {
  db.close()
})

const get = (query = "", method = "GET", withModel = true): Promise<Response> =>
  createApiHandler({
    profile,
    allowedHosts: ["core.test"],
    documents: { db },
    ...(withModel
      ? { draftReply: () => Promise.reject(new Error("not asked")) }
      : {}),
  })(new Request(`http://core.test/replies/prepared${query}`, { method }))

async function replies(query = ""): Promise<CoreApiPreparedReplies["replies"]> {
  const response = await get(query)
  expect(response.status).toBe(200)
  const checked = validateCoreApiPreparedReplies(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value.replies
}
const owed = (thread: string, day: number): Promise<number> =>
  owe(db, {
    thread,
    entityId,
    mails: [
      {
        body: "Can we renew the lease?",
        date: `2030-02-0${String(day)}T08:00:00.000Z`,
      },
    ],
  })
const prepare = (steps: Parameters<typeof scriptedModel>[0]) =>
  prepareReplies(
    depsFor(db, scriptedModel(steps)),
    new AbortController().signal
  )
const newMail = (): void => {
  addDocs(db, [
    {
      ...mail({
        id: "a-2",
        date: "2030-02-09T08:00:00.000Z",
        from: "Cleo Varn",
        body: "Any news?",
        threadId: "a",
      }),
      entityId,
    },
  ])
}

describe("GET /replies/prepared", () => {
  test("goes from being prepared to ready, and back when new mail arrives", async () => {
    const id = await owed("a", 1)
    expect(await replies()).toEqual([
      {
        obligationId: id,
        state: "preparing",
        failure: null,
        preparation: null,
      },
    ])

    await prepare([{ json: PLAIN_REPLY }])
    const [ready] = await replies()
    expect(ready).toMatchObject({
      obligationId: id,
      state: "ready",
      failure: null,
      preparation: {
        outOfDate: false,
        to: "cleo.varn@example.invalid",
        ask: { documentId: sha("a-1") },
      },
    })

    newMail()
    const [stale] = await replies()
    expect(stale).toEqual({
      ...ready,
      state: "preparing",
      preparation: { ...ready?.preparation, outOfDate: true },
    })
  })

  test("a conversation is served the same way, and is out of date once another text comes in", async () => {
    await syncTexts(db, entityId, [
      text("q", "2030-03-01T10:00:00Z", "Can we renew the lease?"),
    ])
    await syncTextObligations(new Date("2030-03-01T12:00:00Z"), {
      db,
      ownerName: "",
      timezone: "Etc/UTC",
      excludeSenders: [],
    })
    await prepare([
      {
        json: {
          ...PLAIN_REPLY,
          topic: "Lease renewal",
          options: [{ outcome: "Answer", body: "Yes let's" }],
        },
      },
    ])
    expect(await replies()).toMatchObject([
      {
        state: "ready",
        preparation: {
          to: MIRA,
          subject: null,
          topic: "Lease renewal",
          outOfDate: false,
        },
      },
    ])
    await syncTexts(db, entityId, [
      text("more", "2030-03-01T10:05:00Z", "For a year"),
    ])
    expect(await replies()).toMatchObject([
      { state: "preparing", preparation: { outOfDate: true } },
    ])
  })

  test("shows a failure with its reason and whether it is tried again", async () => {
    const id = await owed("a", 1)
    await prepare([{ json: { ...PLAIN_REPLY, options: [] } }])
    expect(await replies()).toEqual([
      {
        obligationId: id,
        state: "failed",
        failure: { reason: "refused_by_checks", willRetry: true },
        preparation: null,
      },
    ])
  })

  test("a failure on new mail keeps the old preparation, marked out of date", async () => {
    await owed("a", 1)
    await prepare([{ json: PLAIN_REPLY }])
    newMail()
    await prepare([{ cut: "reply" }])
    expect(await replies()).toMatchObject([
      {
        state: "failed",
        failure: { reason: "cut_short" },
        preparation: { outOfDate: true },
      },
    ])
  })

  test("lists newest first, and only the ids asked for", async () => {
    const older = await owed("a", 1)
    const newer = await owed("b", 2)
    const ids = async (query: string) =>
      (await replies(query)).map((reply) => reply.obligationId)
    expect(await ids("")).toEqual([newer, older])
    expect(await ids(`?ids=${String(older)},999`)).toEqual([older])
  })

  test.each([
    ["0", "0"],
    ["1,", "1,"],
    ["x", "x"],
    ["1;2", "1;2"],
    ["past the limit", Array(201).fill("1").join(",")],
  ])("refuses ids: %s", async (_name, ids) => {
    const response = await get(`?ids=${ids}`)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: { code: "invalid", fields: [{ field: "ids" }] },
    })
  })

  test("takes GET only, and is not served without a local model", async () => {
    expect((await get("", "PUT")).status).toBe(405)
    expect((await get("", "GET", false)).status).toBe(404)
  })
})
