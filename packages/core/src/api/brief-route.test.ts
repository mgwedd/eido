import type { DatabaseSync } from "node:sqlite"
import type { CoreApiBrief, CoreApiError } from "@eido/schemas"
import { validateCoreApiBrief } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { generateBrief } from "../brief/index"
import type { Brief } from "../brief/index"
import { insertBrief } from "../brief/store"
import { confirmExtraction } from "../ledger/index"
import {
  CONFIG,
  NOW,
  fixture,
  putDoc,
  putObligation,
  unconfirmedAmount,
} from "../brief/brief.test-support"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"

let db: DatabaseSync
let handle: ApiHandler
let entityId: string

const SHA_A = "a".repeat(64)
const SHA_B = "b".repeat(64)

beforeEach(async () => {
  const f = await fixture()
  db = f.db
  entityId = f.entityId
  handle = createApiHandler({
    profile: f.profile,
    allowedHosts: ["core.test"],
    basePath: "/api/core",
    documents: { db },
  })
})

const get = (path: string, method = "GET"): Promise<Response> =>
  handle(new Request(`http://core.test/api/core/brief/${path}`, { method }))

const settle = (id: number, status: "done" | "dismissed"): void => {
  db.prepare("UPDATE obligations SET status = ? WHERE id = ?").run(status, id)
}

async function errorOf(response: Response): Promise<CoreApiError["error"]> {
  const body = (await response.json()) as CoreApiError
  return body.error
}

function stored(forDate: string, over: Partial<Brief> = {}): Brief {
  return {
    id: `brief-${forDate}`,
    forDate,
    generatedAt: `${forDate}T06:02:00.000Z`,
    windowStart: "2026-10-31T06:00:00.000Z",
    windowEnd: `${forDate}T06:00:00.000Z`,
    lines: [],
    coverage: {
      messagesRead: 212,
      messagesTotal: 212,
      documentsRead: 5,
      documentsTotal: 6,
      windowStart: "2026-10-31T06:00:00.000Z",
      windowEnd: `${forDate}T06:00:00.000Z`,
      skipped: 0,
    },
    coverageLine:
      "Looked through 212 new messages and 5 of 6 documents since yesterday.",
    ...over,
  }
}

describe("GET /brief/latest", () => {
  test("is 404 when no brief exists", async () => {
    const response = await get("latest")
    expect(response.status).toBe(404)
    expect((await errorOf(response)).code).toBe("not_found")
  })

  test("returns the newest local date's brief, not the most recently inserted", async () => {
    insertBrief(db, stored("2026-11-02"))
    insertBrief(db, stored("2026-10-30"))
    const response = await get("latest")
    expect(response.status).toBe(200)
    const body = (await response.json()) as CoreApiBrief
    expect(body.date).toBe("2026-11-02")
    expect(body.id).toBe("brief-2026-11-02")
  })

  test("carries lines with ledger refs and source spans, coverage, generated time and date", async () => {
    const doc = putDoc(db, entityId, "old", "2026-10-20T05:00:00.000Z")
    const id = await putObligation(db, entityId, doc, {
      action: "Reply to the landlord",
      party: "Landlord Example",
      dueAt: "2026-10-30",
      span: { start: 4, end: 20, message_id: "m-old" },
    })
    const generated = await generateBrief(db, NOW, CONFIG)
    const response = await get("latest")
    const body = (await response.json()) as CoreApiBrief
    expect(validateCoreApiBrief(body).ok).toBe(true)
    expect(body.date).toBe("2026-11-02")
    expect(body.generatedAt).toBe(generated.generatedAt)
    expect(body.coverageLine).toBe(generated.coverageLine)
    expect(body.coverage).toEqual(generated.coverage)
    expect(body.lines).toEqual([
      {
        kind: "overdue",
        text: "Reply to the landlord (Landlord Example): 3 days overdue",
        ledger: { type: "obligation", id: String(id) },
        source: {
          documentId: doc,
          span: { start: 4, end: 20, message_id: "m-old" },
        },
      },
    ])
  })

  test("serves a deferred line as stored", async () => {
    insertBrief(
      db,
      stored("2026-11-02", {
        lines: [
          {
            kind: "deferred",
            text: "Renew the lease (Landlord Example), due 2026-12-01",
            ledger: { type: "obligation", id: "7" },
          },
        ],
      })
    )
    const body = (await (await get("latest")).json()) as CoreApiBrief
    expect(validateCoreApiBrief(body).ok).toBe(true)
    expect(body.lines).toEqual([
      {
        kind: "deferred",
        text: "Renew the lease (Landlord Example), due 2026-12-01",
        ledger: { type: "obligation", id: "7" },
      },
    ])
  })

  test("serves what the card needs to link replies", async () => {
    const lines: Brief["lines"] = [
      {
        kind: "overdue",
        text: "Reply to Avery Quinn: Venue options, waiting 3 days",
        reply: true,
        ledger: { type: "obligation", id: "7" },
        source: { docSha256: SHA_A, start: 0, end: 4 },
      },
      {
        kind: "more",
        text: "3 more replies",
        count: 3,
        ledger: { type: "replies" },
      },
      {
        kind: "deferred",
        text: "Waiting on Blair Stone: Roof quote, for 5 days",
        reply: true,
        ledger: { type: "obligation", id: "8" },
      },
      {
        kind: "more",
        text: "2 more",
        count: 2,
        ledger: { type: "ledger" },
        deferred: true,
      },
    ]
    insertBrief(db, stored("2026-11-02", { lines }))
    const body = (await (await get("latest")).json()) as CoreApiBrief
    expect(validateCoreApiBrief(body).ok).toBe(true)
    expect(body.lines).toEqual([
      {
        kind: "overdue",
        text: "Reply to Avery Quinn: Venue options, waiting 3 days",
        reply: true,
        ledger: { type: "obligation", id: "7" },
        source: { documentId: SHA_A, span: { start: 0, end: 4 } },
      },
      lines[1],
      lines[2],
      lines[3],
    ])
  })

  test("serves detail cites and the more line", async () => {
    insertBrief(
      db,
      stored("2026-11-02", {
        lines: [
          {
            kind: "due",
            text: "Pay the estimated tax: due 2026-11-15",
            ledger: { type: "obligation", id: "7" },
            source: { docSha256: SHA_A, page: 2, start: 30, end: 40 },
            detail: {
              text: "The notice opens a 30 day window.",
              cites: [
                {
                  docSha256: SHA_B,
                  page: 3,
                  injectionSuspected: false,
                  reasons: [],
                },
                { messageId: "m1", injectionSuspected: false, reasons: [] },
              ],
            },
          },
          {
            kind: "more",
            text: "and 4 more in the ledger",
            count: 4,
            ledger: { type: "ledger" },
          },
        ],
      })
    )
    const body = (await (await get("latest")).json()) as CoreApiBrief
    expect(validateCoreApiBrief(body).ok).toBe(true)
    expect(body.lines).toEqual([
      {
        kind: "due",
        text: "Pay the estimated tax: due 2026-11-15",
        ledger: { type: "obligation", id: "7" },
        source: {
          documentId: SHA_A,
          span: { start: 30, end: 40, page: 2 },
        },
        detail: {
          text: "The notice opens a 30 day window.",
          cites: [{ documentId: SHA_B, page: 3 }, { messageId: "m1" }],
        },
      },
      {
        kind: "more",
        text: "and 4 more in the ledger",
        count: 4,
        ledger: { type: "ledger" },
      },
    ])
  })

  test("leaves out what was settled since the brief was made, and stores nothing", async () => {
    const doc = putDoc(db, entityId, "old", "2026-10-20T05:00:00.000Z")
    const due = (action: string, dueAt: string) =>
      putObligation(db, entityId, doc, { action, dueAt })
    const done = await due("Pay the water bill", "2026-10-30")
    const open = await due("Pay the estimated tax", "2026-10-31")
    const amount = await unconfirmedAmount(db, doc, 0.4)
    const generated = await generateBrief(db, NOW, CONFIG)
    expect(generated.lines).toHaveLength(3)

    settle(done, "done")
    await confirmExtraction(db, amount, "2026-11-02T13:00:00.000Z")

    const body = (await (await get("latest")).json()) as CoreApiBrief
    expect(body.lines.map((line) => line.text)).toEqual([
      "Pay the estimated tax: 2 days overdue",
    ])
    expect(body.coverageLine).toBe(generated.coverageLine)
    expect(body.lines[0]).toMatchObject({ ledger: { id: String(open) } })
    // The day's record keeps every line.
    const record = (await (await get("2026-11-02")).json()) as CoreApiBrief
    expect(record.lines).toHaveLength(3)
  })

  test("counts only what is still open in the lines left out", async () => {
    const doc = putDoc(db, entityId, "old", "2026-10-20T05:00:00.000Z")
    const ids: number[] = []
    for (const day of ["30", "29", "28", "27"])
      ids.push(
        await putObligation(db, entityId, doc, {
          action: `Pay bill ${day}`,
          dueAt: `2026-10-${day}`,
        })
      )
    await generateBrief(db, NOW, { ...CONFIG, maxLines: 2 })
    const texts = async () =>
      ((await (await get("latest")).json()) as CoreApiBrief).lines.map(
        (line) => [line.text, "count" in line ? line.count : null]
      )
    const first = ["Pay bill 30: 3 days overdue", null]
    expect(await texts()).toEqual([first, ["3 more due soon", 3]])

    settle(ids[3] ?? 0, "dismissed")
    expect(await texts()).toEqual([first, ["2 more due soon", 2]])

    settle(ids[1] ?? 0, "done")
    settle(ids[2] ?? 0, "done")
    expect(await texts()).toEqual([first])
  })

  test("says so when everything in the brief is settled", async () => {
    const doc = putDoc(db, entityId, "old", "2026-10-20T05:00:00.000Z")
    const id = await putObligation(db, entityId, doc, {
      action: "Pay the water bill",
      dueAt: "2026-10-30",
    })
    await generateBrief(db, NOW, CONFIG)
    settle(id, "done")
    const body = (await (await get("latest")).json()) as CoreApiBrief
    expect(validateCoreApiBrief(body).ok).toBe(true)
    expect(body.lines).toEqual([])
    expect(body.coverageLine).toBe(
      "Everything in this brief is settled. Looked through 0 new messages and 0 documents."
    )
  })

  test("an empty brief is served with no lines", async () => {
    insertBrief(db, stored("2026-11-02"))
    const body = (await (await get("latest")).json()) as CoreApiBrief
    expect(body.lines).toEqual([])
    expect(validateCoreApiBrief(body).ok).toBe(true)
  })
})

describe("GET /brief/:date", () => {
  test("returns that local date's brief", async () => {
    insertBrief(db, stored("2026-11-02"))
    insertBrief(db, stored("2026-10-30"))
    const response = await get("2026-10-30")
    expect(response.status).toBe(200)
    expect(((await response.json()) as CoreApiBrief).id).toBe(
      "brief-2026-10-30"
    )
  })

  test("is 404 for a date with no brief", async () => {
    insertBrief(db, stored("2026-11-02"))
    const response = await get("2026-11-01")
    expect(response.status).toBe(404)
    expect((await errorOf(response)).code).toBe("not_found")
  })

  test.each([
    ["not a date", "yesterday"],
    ["wrong separators", "2026%2F11%2F02"],
    ["no zero padding", "2026-1-2"],
    ["month 13", "2026-13-01"],
    ["day not in month", "2026-02-30"],
    ["trailing text", "2026-11-02x"],
    ["bad escape", "%E0%A4%A"],
  ])("is 400 for a malformed date (%s)", async (_name, value) => {
    insertBrief(db, stored("2026-11-02"))
    const response = await get(value)
    expect(response.status).toBe(400)
    expect((await errorOf(response)).code).toBe("bad_request")
  })

  test("accepts a leap day", async () => {
    insertBrief(db, stored("2028-02-29"))
    expect((await get("2028-02-29")).status).toBe(200)
  })

  test("only GET is allowed", async () => {
    const response = await get("latest", "POST")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET")
  })
})

describe("without a data DB", () => {
  test("the brief is not served", async () => {
    const f = await fixture()
    const bare = createApiHandler({
      profile: f.profile,
      allowedHosts: ["core.test"],
    })
    const response = await bare(new Request("http://core.test/brief/latest"))
    expect(response.status).toBe(404)
  })
})

describe("pending approvals on the latest brief (#40)", () => {
  async function handlerWith(
    pendingApprovals: () => Promise<number>
  ): Promise<ApiHandler> {
    const f = await fixture()
    insertBrief(f.db, stored("2026-11-02"))
    insertBrief(f.db, stored("2026-10-30"))
    return createApiHandler({
      profile: f.profile,
      allowedHosts: ["core.test"],
      documents: { db: f.db },
      pendingApprovals,
    })
  }
  const read = async (handler: ApiHandler, key: string) =>
    handler(new Request(`http://core.test/brief/${key}`))

  test("the latest brief carries the gate's count, and nothing else about the approvals", async () => {
    const response = await read(
      await handlerWith(() => Promise.resolve(3)),
      "latest"
    )
    const body = (await response.json()) as CoreApiBrief
    expect(validateCoreApiBrief(body).ok).toBe(true)
    expect(body.pendingApprovals).toBe(3)
  })

  test("a count of zero is served as zero, not left out", async () => {
    const body = (await (
      await read(await handlerWith(() => Promise.resolve(0)), "latest")
    ).json()) as CoreApiBrief
    expect(body.pendingApprovals).toBe(0)
  })

  test("a brief for a named date is a record of that day and carries no live count", async () => {
    const body = (await (
      await read(await handlerWith(() => Promise.resolve(3)), "2026-10-30")
    ).json()) as CoreApiBrief
    expect("pendingApprovals" in body).toBe(false)
  })

  test("the brief is still served, without the count, when the gate cannot answer", async () => {
    const response = await read(
      await handlerWith(() => Promise.reject(new Error("gate down"))),
      "latest"
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as CoreApiBrief
    expect(validateCoreApiBrief(body).ok).toBe(true)
    expect("pendingApprovals" in body).toBe(false)
  })
})
