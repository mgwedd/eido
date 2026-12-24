import type { DatabaseSync } from "node:sqlite"
import type { ExtractedFields } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import type { SimpleFinAccounts } from "../connectors/simplefin/client"
import { syncSimpleFin } from "../connectors/simplefin/sync"
import type { Entity } from "../profile/types"
import {
  insertExtraction,
  insertLinks,
  insertObligation,
  looksPaid,
} from "./index"
import type { ObligationInput } from "./index"
import { addDocs, ledgerFixture, testDoc } from "./ledger.test-support"
import { TRANSACTIONS_SQL, matchLooksPaid } from "./looks-paid"
import type { BankTransaction, Bill } from "./looks-paid"

// Synthetic payees and amounts only.

const txn = (over: Partial<BankTransaction> = {}): BankTransaction => ({
  id: "checking:1",
  entityId: "ent-a",
  day: "2030-10-28",
  amountCents: -18600,
  currency: "USD",
  description: "RIVERSIDE ELEC BILLPAY 8831",
  paysObligations: [],
  ...over,
})

const bill = (over: Partial<Bill> = {}): Bill => ({
  id: 1,
  entityId: "ent-a",
  open: true,
  party: "Riverside Electric",
  dueAt: "2030-10-29",
  datedAt: "2030-10-05",
  seenAt: "2030-10-05",
  amounts: [{ minor: 18600, currency: "USD" }],
  exact: true,
  ...over,
})

/** The bills that look paid, each with the payment's id. */
const matched = (
  bills: readonly Bill[],
  transactions: readonly BankTransaction[]
): [number, string][] =>
  [...matchLooksPaid(bills, transactions)].map(([id, t]) => [id, t.id])

const PAID: [number, string][] = [[1, "checking:1"]]

describe("matchLooksPaid", () => {
  test("one posted debit of the bill's amount to its payee, near its due date", () => {
    expect(matched([bill()], [txn()])).toEqual(PAID)
  })

  test.each([
    ["another amount", txn({ amountCents: -18601 })],
    ["another currency", txn({ currency: "CAD" })],
    ["money coming in", txn({ amountCents: 18600 })],
    ["an account of another entity", txn({ entityId: "ent-b" })],
    ["another payee", txn({ description: "GROCERY OUTLET 0042" })],
    ["only banking words in common", txn({ description: "ONLINE PAYMENT" })],
    ["no description", txn({ description: "" })],
  ])("claims nothing for %s", (_, transaction) => {
    expect(matched([bill()], [transaction])).toEqual([])
  })

  test.each([
    ["is done", { open: false }],
    ["has no party", { party: null }],
    ["has no due date", { dueAt: null }],
    ["is one of several items whose amount is not known", { exact: false }],
  ])("claims nothing for a bill that %s", (_, over) => {
    expect(matched([bill(over)], [txn()])).toEqual([])
  })

  test.each([
    ["30 days before it is due", "2030-09-29", true],
    ["31 days before it is due", "2030-09-28", false],
    ["7 days after it is due", "2030-11-05", true],
    ["8 days after it is due", "2030-11-06", false],
  ])("a debit posted %s: %s", (_, day, claimed) => {
    const early = bill({ datedAt: "2030-09-01" })
    expect(matched([early], [txn({ day })])).toEqual(claimed ? PAID : [])
  })

  test("a debit posted before the bill's date is for something else", () => {
    const dated = bill({ datedAt: "2030-10-20" })
    expect(matched([dated], [txn({ day: "2030-10-19" })])).toEqual([])
    expect(matched([dated], [txn({ day: "2030-10-20" })])).toEqual(PAID)
  })

  test("a bill with no date of its own counts from the day Eido saw it", () => {
    const undated = bill({ datedAt: null, seenAt: "2030-10-20" })
    expect(matched([undated], [txn({ day: "2030-10-19" })])).toEqual([])
    expect(matched([undated], [txn({ day: "2030-10-20" })])).toEqual(PAID)
  })

  test.each([
    ["Riverside Electric Company", "Payment to RIVERSIDE", true],
    ["Électricité du Lac", "ELECTRICITE LAC SA", true],
    ["billing@harborwater.example.invalid", "HARBORWATER 0091", true],
    ["Harbor Bank Card Services", "CARD PAYMENT ONLINE BANK", false],
    ["Unit 4417 LLC", "CHECK 4417", false],
    ["PG Co", "PG CO 22", false],
  ])("party %s and description %s: %s", (party, description, claimed) => {
    expect(matched([bill({ party })], [txn({ description })])).toEqual(
      claimed ? PAID : []
    )
  })

  describe("two payments could be the one", () => {
    test.each([
      ["in the same account", {}],
      ["in another account", { id: "card:1" }],
      ["of another entity", { id: "card:1", entityId: "ent-b" }],
      ["to someone else", { description: "GROCERY OUTLET 0042" }],
    ])("a second debit %s", (_, over) => {
      const second = txn({ id: "checking:2", day: "2030-10-20", ...over })
      expect(matched([bill()], [txn(), second])).toEqual([])
    })

    test("a second debit in another currency, or outside the window, is no candidate", () => {
      expect(
        matched(
          [bill()],
          [
            txn(),
            txn({ id: "x", currency: "CAD" }),
            txn({ id: "y", day: "2030-09-04" }),
          ]
        )
      ).toEqual(PAID)
    })
  })

  describe("the money came back or only moved", () => {
    test.each([
      ["a refund or returned payment days later", "2030-11-02", {}],
      ["a refund two months later", "2030-12-28", {}],
      [
        "a transfer that reached another account first",
        "2030-10-24",
        { id: "savings:1", description: "TRANSFER FROM CHECKING" },
      ],
    ])("%s", (_, day, over) => {
      const credit = txn({ id: "checking:2", amountCents: 18600, day, ...over })
      expect(matched([bill()], [txn(), credit])).toEqual([])
    })

    test("money in of that amount well before the payment, or another amount, is unrelated", () => {
      expect(
        matched(
          [bill()],
          [
            txn(),
            txn({ id: "a", amountCents: 18600, day: "2030-10-22" }),
            txn({ id: "b", amountCents: 18500, day: "2030-10-30" }),
          ]
        )
      ).toEqual(PAID)
    })
  })

  describe("two bills could be the one", () => {
    test.each([
      ["open", {}],
      ["already done", { open: false }],
      ["of another party", { party: "Lakeside Water" }],
      ["of another entity", { entityId: "ent-b" }],
      ["with no due date", { dueAt: null }],
      ["that may be of that amount", { exact: false }],
    ])("a second bill %s", (_, over) => {
      const other = bill({ id: 2, dueAt: "2030-11-01", ...over })
      expect(matched([bill(), other], [txn()])).toEqual([])
    })

    test("a debit already linked to another bill", () => {
      expect(matched([bill()], [txn({ paysObligations: [9] })])).toEqual([])
      expect(matched([bill()], [txn({ paysObligations: [1] })])).toEqual(PAID)
    })

    test("a bill of another amount, or long out of the window, is no candidate", () => {
      const water = bill({ id: 2, amounts: [{ minor: 5000, currency: "USD" }] })
      const spring = bill({ id: 3, dueAt: "2030-04-29", datedAt: "2030-04-05" })
      expect(matched([bill(), water, spring], [txn()])).toEqual(PAID)
    })
  })

  describe("the same amount every month", () => {
    const month = (id: number, mm: string, over: Partial<Bill> = {}): Bill =>
      bill({
        id,
        dueAt: `2030-${mm}-29`,
        datedAt: `2030-${mm}-05`,
        seenAt: `2030-${mm}-05`,
        ...over,
      })
    const paid = (mm: string): BankTransaction =>
      txn({ id: `t-${mm}`, day: `2030-${mm}-28` })

    test("each open month gets its own payment, and the unpaid month none", () => {
      expect(
        matched(
          [month(9, "09"), month(10, "10"), month(11, "11")],
          [paid("09"), paid("10")]
        )
      ).toEqual([
        [9, "t-09"],
        [10, "t-10"],
      ])
    })

    test("last month's payment is not taken for this month's bill", () => {
      expect(
        matched(
          [month(10, "10", { open: false }), month(11, "11")],
          [paid("10")]
        )
      ).toEqual([])
    })

    test("next month's bill, dated after the payment, does not hold back this month's", () => {
      const next = month(11, "11", { dueAt: "2030-11-27" })
      expect(matched([month(10, "10"), next], [paid("10")])).toEqual([
        [10, "t-10"],
      ])
    })

    test("one payment while two months are open claims neither: it may be last month's, late", () => {
      expect(matched([month(9, "09"), month(10, "10")], [paid("10")])).toEqual(
        []
      )
    })

    test("a month the owner closed by hand does not hold back the next", () => {
      expect(
        matched(
          [month(9, "09", { open: false }), month(10, "10")],
          [paid("10")]
        )
      ).toEqual([[10, "t-10"]])
    })

    test("a bill left open for over 60 days no longer holds back newer ones", () => {
      expect(matched([month(8, "08"), month(10, "10")], [paid("10")])).toEqual(
        []
      )
      expect(
        matched(
          [month(8, "08", { dueAt: "2030-08-28" }), month(10, "10")],
          [paid("10")]
        )
      ).toEqual([[10, "t-10"]])
    })
  })
})

describe("looksPaid", () => {
  let db: DatabaseSync
  let property: Entity
  let doc = 0

  const fieldsOf = (
    minor: number,
    over: Partial<ExtractedFields> = {}
  ): ExtractedFields => ({
    action: { raw: "Pay the electricity bill", span: { start: 0, end: 24 } },
    party: { raw: "Riverside Electric", span: { start: 30, end: 48 } },
    amount: {
      raw: "$1",
      span: { start: 50, end: 52 },
      status: "parsed",
      value: { amount_minor: minor, currency: "USD" },
    },
    ...over,
  })

  async function addExtraction(docId: string, fields: ExtractedFields) {
    await insertExtraction(db, {
      docId,
      schema: "extracted-fields",
      status: "extracted",
      fields,
      confidence: Object.fromEntries(
        Object.keys(fields).map((field) => [field, 0.9])
      ),
      model: "local-test-model",
      createdAt: "2030-10-05T00:00:00.000Z",
    })
  }

  /** Stores the item as extraction does: its fields, and an obligation written from them. */
  async function addItem(
    docId: string,
    fields: ExtractedFields,
    over: Partial<ObligationInput> = {}
  ): Promise<number> {
    await addExtraction(docId, fields)
    return insertObligation(db, {
      entityId: property.id,
      action: fields.action.raw,
      ...(fields.party === undefined ? {} : { party: fields.party.raw }),
      dueAt: "2030-10-29",
      status: "open",
      docId,
      span: fields.action.span,
      ...over,
    })
  }

  function addMail(): string {
    const [docId = ""] = addDocs(db, [
      testDoc(`bill-${String(++doc)}`, {
        entityId: property.id,
        title: "Your bill",
        occurredAt: "2030-10-05T12:00:00.000Z",
      }),
    ])
    return docId
  }

  /** Runs the real SimpleFIN sync over one account's transactions. */
  async function bank(
    transactions: {
      id: string
      amount: string
      day?: string
      pending?: boolean
    }[]
  ): Promise<void> {
    const seconds = (day: string) => Date.parse(`${day}T12:00:00Z`) / 1000
    const read: SimpleFinAccounts = {
      errors: [],
      incomplete: false,
      accounts: [
        {
          id: "checking",
          name: "Everyday",
          currency: "USD",
          balance: "10.00",
          balanceDate: undefined,
          rejected: 0,
          transactions: transactions.map(({ id, amount, day, pending }) => ({
            id,
            amount,
            posted: seconds(day ?? "2030-10-28"),
            pending: pending ?? false,
            description: "RIVERSIDE ELEC BILLPAY 8831",
            raw: {},
          })),
        },
      ],
    }
    db.prepare(
      "INSERT INTO accounts (id, connector, name, currency, entity_id) VALUES ('checking', 'simplefin', 'Everyday', 'USD', ?)"
    ).run(property.id)
    await syncSimpleFin({
      db,
      client: { getAccounts: () => Promise.resolve(read) },
      now: () => Date.parse("2030-11-02T00:00:00Z"),
    })
  }

  beforeEach(async () => {
    ;({ db, property } = await ledgerFixture())
  })

  test("says what was paid, to whom as the bank wrote it, and when", async () => {
    const id = await addItem(addMail(), fieldsOf(18600))
    await bank([{ id: "1", amount: "-186.00" }])
    expect([...looksPaid(db, [id])]).toEqual([
      [
        id,
        {
          amountCents: 18600,
          currency: "USD",
          payee: "RIVERSIDE ELEC BILLPAY 8831",
          paidOn: "2030-10-28",
        },
      ],
    ])
  })

  test("changes nothing: the bill stays open", async () => {
    const id = await addItem(addMail(), fieldsOf(18600))
    await bank([{ id: "1", amount: "-186.00" }])
    looksPaid(db, [id])
    expect(
      db.prepare("SELECT status FROM obligations WHERE id = ?").get(id)
    ).toEqual({ status: "open" })
  })

  test("a pending payment is not a payment yet", async () => {
    const id = await addItem(addMail(), fieldsOf(18600))
    await bank([{ id: "1", amount: "-186.00", pending: true }])
    expect(looksPaid(db, [id]).size).toBe(0)
  })

  test("a payment that was returned is not a payment", async () => {
    const id = await addItem(addMail(), fieldsOf(18600))
    await bank([
      { id: "1", amount: "-186.00" },
      { id: "2", amount: "186.00", day: "2030-10-31" },
    ])
    expect(looksPaid(db, [id]).size).toBe(0)
  })

  test("answers only for the bills asked about, weighing the others", async () => {
    const first = await addItem(addMail(), fieldsOf(18600))
    const second = await addItem(addMail(), fieldsOf(5000))
    await bank([
      { id: "1", amount: "-186.00" },
      { id: "2", amount: "-50.00" },
    ])
    expect([...looksPaid(db, [second]).keys()]).toEqual([second])
    await addItem(addMail(), fieldsOf(18600))
    expect([...looksPaid(db, [first, second]).keys()]).toEqual([second])
  })

  test("two bills in one mail are each held to their own amount", async () => {
    const docId = addMail()
    const gas = {
      action: { raw: "Pay the gas bill", span: { start: 60, end: 76 } },
    }
    const power = await addItem(docId, fieldsOf(18600))
    const other = await addItem(docId, fieldsOf(5000, gas))
    await bank([{ id: "1", amount: "-186.00" }])
    expect([...looksPaid(db, [power, other]).keys()]).toEqual([power])
  })

  test("two bills worded alike in one mail are told apart by where they stand", async () => {
    const docId = addMail()
    const again = {
      action: { raw: "Pay the electricity bill", span: { start: 60, end: 84 } },
    }
    const first = await addItem(docId, fieldsOf(18600))
    await addItem(docId, fieldsOf(5000, again))
    await bank([{ id: "1", amount: "-186.00" }])
    expect([...looksPaid(db, [first]).keys()]).toEqual([first])
  })

  test("a bill whose own amount cannot be told from its document's claims nothing", async () => {
    const id = await addItem(addMail(), fieldsOf(18600), {
      action: "Pay something else",
    })
    await bank([{ id: "1", amount: "-186.00" }])
    expect(looksPaid(db, [id]).size).toBe(0)
  })

  test("uses the amount read last when a document was read again", async () => {
    const docId = addMail()
    const id = await addItem(docId, fieldsOf(18600))
    await addExtraction(docId, fieldsOf(9500))
    await bank([
      { id: "1", amount: "-186.00" },
      { id: "2", amount: "-95.00" },
    ])
    expect(looksPaid(db, [id]).get(id)?.amountCents).toBe(9500)
  })

  test.each([
    ["dismissed", { status: "dismissed" }],
    ["done", { status: "done" }],
    ["a reply to send", { direction: "owed" }],
  ] satisfies [string, Partial<ObligationInput>][])(
    "nothing is said of an obligation that is %s",
    async (_, over) => {
      const id = await addItem(addMail(), fieldsOf(18600), over)
      await bank([{ id: "1", amount: "-186.00" }])
      expect(looksPaid(db, [id]).size).toBe(0)
    }
  )

  test("a duplicate the owner dismissed does not hold back the bill", async () => {
    const id = await addItem(addMail(), fieldsOf(18600))
    await addItem(addMail(), fieldsOf(18600), { status: "dismissed" })
    await bank([{ id: "1", amount: "-186.00" }])
    expect([...looksPaid(db, [id]).keys()]).toEqual([id])
  })

  test("an item of the same document whose amount is not known holds the bill back until it is dismissed", async () => {
    const docId = addMail()
    const id = await addItem(docId, fieldsOf(18600))
    const other = await insertObligation(db, {
      entityId: property.id,
      action: "Renew the permit",
      status: "open",
      docId,
      span: { start: 90, end: 95 },
    })
    await bank([{ id: "1", amount: "-186.00" }])
    expect(looksPaid(db, [id]).size).toBe(0)
    db.prepare("UPDATE obligations SET status = 'dismissed' WHERE id = ?").run(
      other
    )
    expect([...looksPaid(db, [id]).keys()]).toEqual([id])
  })

  test("a debit Transactions shows as another bill's payment is not claimed", async () => {
    const id = await addItem(addMail(), fieldsOf(18600))
    const other = await addItem(addMail(), fieldsOf(18600), {
      status: "dismissed",
    })
    await bank([{ id: "1", amount: "-186.00" }])
    db.exec("DELETE FROM links")
    await insertLinks(db, [
      {
        src: "txn:checking:1",
        dst: `obl:${other}`,
        kind: "pays",
        confidence: 0.9,
        origin: "match",
      },
    ])
    expect(looksPaid(db, [id]).size).toBe(0)
  })

  test("finds the transactions by their posted date", () => {
    const steps = db
      .prepare(`EXPLAIN QUERY PLAN ${TRANSACTIONS_SQL}`)
      .all("2030-01-01", "[18600]")
      .map((row) => String(row["detail"]))
    expect(steps).toContain(
      "SEARCH transactions USING INDEX transactions_posted (posted_at>?)"
    )
  })
})
