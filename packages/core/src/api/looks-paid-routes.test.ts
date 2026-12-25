import type { DatabaseSync } from "node:sqlite"
import {
  validateCoreApiBrief,
  validateCoreApiObligationList,
  validateCoreApiTodayDueSoon,
} from "@eido/schemas"
import type { ExtractedFields } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { CONFIG } from "../brief/brief.test-support"
import { generateBrief } from "../brief/index"
import {
  createObligationStateStore,
  insertExtraction,
  insertObligation,
} from "../ledger/index"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"

// Where a bill the bank seems to show as paid says so: Due soon, the Ledger's list and the latest
// brief. The rule itself is tested in ledger/looks-paid.test.ts.

const NOW = new Date("2026-11-02T12:00:00.000Z")
const PAYMENT = {
  amountCents: 18600,
  currency: "USD",
  payee: "RIVERSIDE ELEC BILLPAY",
  paidOn: "2026-10-28",
}

let db: DatabaseSync
let handle: ApiHandler
let paid: number
let unpaid: number

beforeEach(async () => {
  const f = await ledgerFixture()
  db = f.db
  const entityId = f.property.id
  handle = createApiHandler({
    profile: f.profile,
    allowedHosts: ["core.test"],
    documents: { db },
    obligations: createObligationStateStore(db, {
      audit: () => Promise.resolve(),
    }),
    now: () => NOW,
  })
  const add = async (name: string, party: string, minor: number) => {
    const span = { start: 0, end: 12 }
    const fields: ExtractedFields = {
      action: { raw: `Pay ${party}`, span },
      party: { raw: party, span },
      amount: {
        raw: "$1",
        span,
        status: "parsed",
        value: { amount_minor: minor, currency: "USD" },
      },
    }
    const [docId = ""] = addDocs(db, [
      testDoc(name, { entityId, occurredAt: "2026-10-05T12:00:00.000Z" }),
    ])
    await insertExtraction(db, {
      docId,
      schema: "extracted-fields",
      status: "extracted",
      fields,
      confidence: { action: 0.9, party: 0.9, amount: 0.9 },
      model: "local-test-model",
      createdAt: "2026-10-05T12:00:00.000Z",
    })
    return insertObligation(db, {
      entityId,
      action: fields.action.raw,
      party,
      dueAt: "2026-10-30",
      status: "open",
      docId,
      span,
    })
  }
  paid = await add("power", "Riverside Electric", 18600)
  unpaid = await add("water", "Lakeside Water", 4200)
  db.prepare(
    "INSERT INTO accounts (id, connector, name, currency) VALUES ('acc', 'simplefin', 'Everyday', 'USD')"
  ).run()
  db.prepare(
    `INSERT INTO transactions
       (id, account_id, entity_id, posted_at, amount_cents, currency, description, raw_json, ingested_at)
     VALUES ('acc:1', 'acc', ?, '2026-10-28T12:00:00.000Z', -18600, 'USD', ?, '{}', '2026-10-29T00:00:00.000Z')`
  ).run(entityId, PAYMENT.payee)
})

async function get<T>(
  path: string,
  validate: (
    body: unknown
  ) => { ok: true; value: T } | { ok: false; errors: string[] }
): Promise<T> {
  const response = await handle(new Request(`http://core.test${path}`))
  expect(response.status).toBe(200)
  const checked = validate(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const markPaid = (id: number) =>
  handle(
    new Request(`http://core.test/obligations/${String(id)}/done`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  )

describe("a bill that looks paid", () => {
  test("says so in Due soon, and stays listed", async () => {
    const page = await get("/today/due-soon", validateCoreApiTodayDueSoon)
    expect(page.entries.map((e) => [e.id, e.looksPaid])).toEqual([
      [paid, PAYMENT],
      [unpaid, undefined],
    ])
  })

  test("says so in the Ledger while it is open", async () => {
    const list = () => get("/obligations", validateCoreApiObligationList)
    expect(
      (await list()).obligations.map((o) => [o.id, o.status, o.looksPaid])
    ).toEqual([
      [paid, "open", PAYMENT],
      [unpaid, "open", undefined],
    ])
    expect((await markPaid(paid)).status).toBe(200)
    expect(
      (await list()).obligations.map((o) => [o.id, o.status, o.looksPaid])
    ).toEqual([
      [paid, "done", undefined],
      [unpaid, "open", undefined],
    ])
  })

  test("gives the amount and the mail's date of each bill, paid or not", async () => {
    await markPaid(paid)
    // An amount somewhere in its document is not said to be this one's.
    const { obligations: before } = await get(
      "/obligations",
      validateCoreApiObligationList
    )
    const entityId = before[0]?.entity.id ?? ""
    const [docId = ""] = addDocs(db, [testDoc("undated", { entityId })])
    const span = { start: 0, end: 12 }
    await insertExtraction(db, {
      docId,
      schema: "extracted-fields",
      status: "extracted",
      fields: {
        action: { raw: "Pay the other one", span },
        amount: {
          raw: "$9",
          span,
          status: "parsed",
          value: { amount_minor: 900, currency: "USD" },
        },
      },
      confidence: { action: 0.9, amount: 0.9 },
      model: "local-test-model",
      createdAt: "2026-10-05T12:00:00.000Z",
    })
    const unsure = await insertObligation(db, {
      entityId,
      action: "Renew the permit",
      status: "open",
      docId,
      span,
    })
    const list = await get("/obligations", validateCoreApiObligationList)
    expect(
      list.obligations.map((o) => [o.id, o.amount, o.source.occurredAt])
    ).toEqual([
      [
        paid,
        { amountCents: 18600, currency: "USD" },
        "2026-10-05T12:00:00.000Z",
      ],
      [
        unpaid,
        { amountCents: 4200, currency: "USD" },
        "2026-10-05T12:00:00.000Z",
      ],
      [unsure, undefined, undefined],
    ])
  })

  test("keeps its line in the latest brief, marked, until the owner closes it", async () => {
    const stored = await generateBrief(db, NOW, CONFIG)
    const latest = () => get("/brief/latest", validateCoreApiBrief)
    const lines = async () =>
      (await latest()).lines.map((line) => [
        line.text,
        "looksPaid" in line ? line.looksPaid : undefined,
      ])
    const water = ["Pay Lakeside Water: 3 days overdue", undefined]
    expect(await lines()).toEqual([
      ["Pay Riverside Electric: 3 days overdue", PAYMENT],
      water,
    ])
    // The payment is not written into the brief, nor served in the record of that morning.
    expect(JSON.stringify(stored)).not.toContain("RIVERSIDE")
    const record = await get("/brief/2026-11-02", validateCoreApiBrief)
    expect(JSON.stringify(record)).not.toContain("looksPaid")

    await markPaid(paid)
    expect(await lines()).toEqual([water])
  })

  test("marks a deferred line too, and leaves the line that counts the rest alone", async () => {
    await generateBrief(db, NOW, CONFIG)
    const lines = [
      {
        kind: "deferred",
        text: "Pay Riverside Electric, due Oct 30",
        ledger: { type: "obligation", id: String(paid) },
      },
      {
        kind: "deferred",
        text: 'Confirm amount: "$186.00"',
        ledger: { type: "extraction", id: String(paid) },
      },
      { kind: "more", text: "1 more", count: 1, ledger: { type: "ledger" } },
    ]
    db.prepare("UPDATE briefs SET lines_json = ?").run(JSON.stringify(lines))
    const body = await get("/brief/latest", validateCoreApiBrief)
    expect(body.lines).toEqual([
      { ...lines[0], looksPaid: PAYMENT },
      lines[1],
      lines[2],
    ])
  })
})
