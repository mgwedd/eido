import type { DatabaseSync } from "node:sqlite"
import type { CoreApiLooksPaid } from "@eido/schemas"
import { tokenize } from "../index/text"
import { PAYMENT_DAYS_AFTER_DUE, PAYMENT_DAYS_BEFORE_DUE } from "./payments"

// Which open bills the bank says were paid. It is a hint, worked out when a bill is read and never
// stored, and it never closes a bill: a wrong close is a missed payment. So the rule claims
// nothing unless one bill and one payment fit each other and nothing else fits either.
// Deterministic, no model. It is stricter than the `pays` link of payments.ts, which only shows a
// bill beside a transaction.

/**
 * An older bill still open this long after it was due, with no payment of its own in sight, may be
 * what a debit of its amount paid late. Past it, it no longer holds back newer bills.
 */
const LATE_DAYS = 60
/** The two sides of a transfer between own accounts can post a few days apart. */
const TRANSFER_DAYS = 5
const DAY_MS = 86_400_000

/** Words of bank descriptions, companies and addresses that say nothing about who was paid. */
const NOISE = new Set(
  (
    "the and for from with your our " +
    "ach atm autopay auto bank bill billing billpay card check checkcard checking credit debit des " +
    "deposit direct echeck electronic epay invoice mobile online pay payment payments pmt ppd " +
    "purchase recurring ref savings statement transaction transfer trn web withdrawal xfer zelle " +
    "account accounts company corp corporation group inc limited llc llp ltd service services usa " +
    "com edu gov info mail net noreply org reply support www"
  ).split(" ")
)

/** Words of three letters or more that can name a payee. */
function payeeWords(text: string): Set<string> {
  return new Set(
    tokenize(text).filter(
      (word) => word.length >= 3 && !/^\p{N}+$/u.test(word) && !NOISE.has(word)
    )
  )
}

const sharesPayeeWord = (a: string, b: string): boolean => {
  const words = payeeWords(a)
  return [...payeeWords(b)].some((word) => words.has(word))
}

export interface BankTransaction {
  id: string
  entityId: string
  /** YYYY-MM-DD, the day the bank posted it. */
  day: string
  /** Signed: below zero is money out. */
  amountCents: number
  currency: string
  description: string
  /** Already shown as paying these obligations (the `pays` links of payments.ts). */
  paysObligations: readonly number[]
}

export interface Bill {
  id: number
  entityId: string
  open: boolean
  party: string | null
  /** YYYY-MM-DD. */
  dueAt: string | null
  /** The day its document is dated; null when the document says none. */
  datedAt: string | null
  /** The day Eido first saw its document. */
  seenAt: string
  /** The amounts it may be for: its own, or every one of its document when it is not known which. */
  amounts: readonly { minor: number; currency: string }[]
  /** `amounts` is its own amount. */
  exact: boolean
}

/** Whole days from `from` to `to`, both YYYY-MM-DD. */
const days = (from: string, to: string): number =>
  (Date.parse(to) - Date.parse(from)) / DAY_MS

/** `t` posted in the window in which `bill` would normally be paid, not before the bill existed. */
function inWindow(t: BankTransaction, bill: Bill): boolean {
  if (bill.datedAt !== null && t.day < bill.datedAt) return false
  if (bill.dueAt === null) {
    const span = PAYMENT_DAYS_BEFORE_DUE + PAYMENT_DAYS_AFTER_DUE
    return Math.abs(days(bill.datedAt ?? bill.seenAt, t.day)) <= span
  }
  const late = days(bill.dueAt, t.day)
  return late >= -PAYMENT_DAYS_BEFORE_DUE && late <= PAYMENT_DAYS_AFTER_DUE
}

function sameAmount(t: BankTransaction, bill: Bill): boolean {
  return bill.amounts.some(
    ({ minor, currency }) =>
      Math.abs(t.amountCents) === minor && t.currency === currency
  )
}

/**
 * The one payment that fits each open bill, by bill id. A payment fits when it is posted money out
 * of the bill's exact amount and currency, from an account of the same entity, from 30 days before
 * the due date to 7 days after it and not before the bill's own date, and its description shares a
 * word with the bill's party.
 *
 * Nothing is claimed when anything else could be the answer: a second debit of that amount in the
 * window, in any account and to anyone; another bill of that amount the debit could have paid,
 * done ones too, and an older one still open that it could have paid late; the same amount coming
 * back in, which is a refund, a returned payment or a transfer between own accounts; or a debit
 * already linked to another bill. Pure.
 */
export function matchLooksPaid(
  bills: readonly Bill[],
  transactions: readonly BankTransaction[]
): Map<number, BankTransaction> {
  const found = new Map<number, BankTransaction>()
  const debits = transactions.filter((t) => t.amountCents < 0)
  const credits = transactions.filter((t) => t.amountCents > 0)
  const debitsFor = (bill: Bill): BankTransaction[] =>
    debits.filter((t) => sameAmount(t, bill) && inWindow(t, bill))
  const mayHavePaid = (t: BankTransaction, bill: Bill): boolean => {
    if (!sameAmount(t, bill)) return false
    if (inWindow(t, bill)) return true
    if (!bill.open || bill.dueAt === null) return false
    const late = days(bill.dueAt, t.day)
    return late > 0 && late <= LATE_DAYS && debitsFor(bill).length === 0
  }
  for (const bill of bills) {
    if (!bill.open || !bill.exact) continue
    if (bill.dueAt === null || bill.party === null) continue
    const [payment, ...others] = debitsFor(bill)
    if (payment === undefined || others.length > 0) continue
    if (payment.entityId !== bill.entityId) continue
    if (payment.day < (bill.datedAt ?? bill.seenAt)) continue
    if (!sharesPayeeWord(payment.description, bill.party)) continue
    if (payment.paysObligations.some((id) => id !== bill.id)) continue
    if (bills.some((b) => b.id !== bill.id && mayHavePaid(payment, b))) continue
    const cameBack = credits.some(
      (t) => sameAmount(t, bill) && days(payment.day, t.day) >= -TRANSFER_DAYS
    )
    if (!cameBack) found.set(bill.id, payment)
  }
  return found
}

type Row = Record<string, unknown>

const day = (value: unknown): string | null => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN
  return Number.isNaN(at) ? null : new Date(at).toISOString().slice(0, 10)
}

/**
 * Every bill with an amount, or those of `ids`: an obligation that is no reply to send or wait for, and is not
 * dismissed. A document can hold several, each with an extraction of its own, so a bill's amount is
 * that of the newest extraction with the bill's own action, party and place in the text.
 */
function readBills(db: DatabaseSync, ids?: readonly number[]): Bill[] {
  const rows = db
    .prepare(
      `SELECT o.id, o.entity_id, o.status, o.party, o.due_at, t.occurred_at, d.ingested_at,
              json_extract(e.fields_json, '$.amount.value.amount_minor') AS minor,
              json_extract(e.fields_json, '$.amount.value.currency') AS currency,
              json_extract(e.fields_json, '$.action.raw') = o.action
                AND json_extract(e.fields_json, '$.party.raw') IS o.party
                AND json_extract(e.fields_json, '$.action.span') = o.source_span AS own
       FROM obligations o
       JOIN extractions e ON e.doc_id = o.doc_id AND e.status = 'extracted'
       JOIN documents d ON d.sha256 = o.doc_id
       LEFT JOIN document_text t ON t.sha256 = o.doc_id
       WHERE o.status <> 'dismissed' AND o.direction IS NULL
         ${ids === undefined ? "" : "AND o.id IN (SELECT value FROM json_each(?))"}
         AND json_extract(e.fields_json, '$.amount.status') = 'parsed'
         AND json_type(e.fields_json, '$.amount.value.amount_minor') = 'integer'
         AND json_type(e.fields_json, '$.amount.value.currency') = 'text'
       ORDER BY o.id, own DESC, e.id DESC`
    )
    .all(...(ids === undefined ? [] : [JSON.stringify(ids)]))
  const bills = new Map<number, Bill>()
  for (const row of rows) {
    const id = Number(row["id"])
    const amount = {
      minor: Number(row["minor"]),
      currency: String(row["currency"]),
    }
    const known = bills.get(id)
    if (known === undefined) bills.set(id, billOf(row, id, amount))
    else if (!known.exact)
      bills.set(id, { ...known, amounts: [...known.amounts, amount] })
  }
  return [...bills.values()]
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

function billOf(row: Row, id: number, amount: Bill["amounts"][number]): Bill {
  return {
    id,
    entityId: String(row["entity_id"]),
    open: row["status"] === "open",
    party: text(row["party"]),
    dueAt: text(row["due_at"]),
    datedAt: day(row["occurred_at"]),
    seenAt: day(row["ingested_at"]) ?? "9999-12-31",
    amounts: [amount],
    exact: row["own"] === 1,
  }
}

/** The amount each of the obligations `ids` asks for, by id; no entry when it has none of its own. */
export function billAmounts(
  db: DatabaseSync,
  ids: readonly number[]
): Map<number, Bill["amounts"][number]> {
  return new Map(
    readBills(db, ids).flatMap(({ id, exact, amounts: [amount] }) =>
      exact && amount !== undefined && amount.minor > 0
        ? [[id, amount] as const]
        : []
    )
  )
}

/** Exported for the test of its query plan. */
export const TRANSACTIONS_SQL = `
  SELECT id, entity_id, posted_at, amount_cents, currency, description FROM transactions
  WHERE posted_at >= ? AND abs(amount_cents) IN (SELECT value FROM json_each(?))`

/** Transactions of one of these amounts, in or out, posted since `from`. */
function readTransactions(
  db: DatabaseSync,
  from: string,
  minors: readonly number[]
): BankTransaction[] {
  const links = db.prepare(
    "SELECT CAST(substr(dst, 5) AS INTEGER) AS id FROM links WHERE src = ? AND kind = 'pays'"
  )
  return db
    .prepare(TRANSACTIONS_SQL)
    .all(from, JSON.stringify(minors))
    .flatMap((row) => {
      const id = String(row["id"])
      const posted = day(row["posted_at"])
      if (posted === null) return []
      return {
        id,
        entityId: String(row["entity_id"]),
        day: posted,
        amountCents: Number(row["amount_cents"]),
        currency: String(row["currency"]),
        description: String(row["description"]),
        paysObligations: links.all(`txn:${id}`).map((l) => Number(l["id"])),
      }
    })
}

/**
 * What the bank says of the obligations `ids`, by id: the payment that seems to have paid each, or
 * no entry. Only posted transactions are ever stored, so a pending one is not seen.
 */
export function looksPaid(
  db: DatabaseSync,
  ids: readonly number[]
): Map<number, CoreApiLooksPaid> {
  const result = new Map<number, CoreApiLooksPaid>()
  const bank = db.prepare("SELECT 1 FROM transactions LIMIT 1").get()
  if (ids.length === 0 || bank === undefined) return result
  const asked = new Set(ids)
  const bills = readBills(db)
  const wanted = bills.filter((b) => asked.has(b.id) && b.open && b.exact)
  const dues = wanted.flatMap((b) => b.dueAt ?? []).sort()
  const [earliest] = dues
  if (earliest === undefined) return result
  // Back far enough to see the payments of an older bill that a payment of these could be late for.
  const from = new Date(
    Date.parse(earliest) - (2 * PAYMENT_DAYS_BEFORE_DUE + LATE_DAYS) * DAY_MS
  ).toISOString()
  const minors = new Set(wanted.flatMap((b) => b.amounts.map((a) => a.minor)))
  const matches = matchLooksPaid(
    bills.filter((b) => b.amounts.some((a) => minors.has(a.minor))),
    readTransactions(db, from, [...minors])
  )
  for (const [id, t] of matches) {
    if (!asked.has(id)) continue
    result.set(id, {
      amountCents: -t.amountCents,
      currency: t.currency,
      payee: t.description.trim(),
      paidOn: t.day,
    })
  }
  return result
}
