import type { CoreApiLooksPaid } from "@eido/schemas"
import type { ObligationChangeFailure } from "@/lib/ledger"
import { formatMoney, formatPostedDate } from "@/lib/transactions"

/** The bank payment core found for an open bill (`looksPaid`). Only the owner closes the bill. */
export type LooksPaid = CoreApiLooksPaid

/** "Looks paid: $186.00 to RIVERSIDE ELEC on Oct 28". The payee is written as the bank wrote it. */
export function looksPaidText(paid: LooksPaid, now: Date): string {
  const amount = formatMoney(paid.amountCents, paid.currency)
  return `Looks paid: ${amount} to ${paid.payee} on ${formatPostedDate(paid.paidOn, now)}`
}

/** What the brief adds to the line of such a bill: "looks paid Oct 28". */
export function looksPaidNote(paid: LooksPaid, now: Date): string {
  return `looks paid ${formatPostedDate(paid.paidOn, now)}`
}

/**
 * The bills the owner said are not paid, on this device, each with the day of the payment that was
 * suggested: another payment later is a new suggestion. Ids and dates only, no payee or amount, so
 * it stays when the session ends, like the entity picked on My day.
 */
const NOT_PAID_KEY = "eido-not-paid"
/** The newest kept; an older one has long left the lists. */
const MAX_KEPT = 200

const NONE: readonly string[] = []
const listeners = new Set<() => void>()
/** The last text read and what it holds, so an unchanged store gives the same array. */
let last: { raw: string | null; keys: readonly string[] } = {
  raw: null,
  keys: NONE,
}

export function notPaidKey(
  obligationId: number | string,
  paid: LooksPaid
): string {
  return `${obligationId}:${paid.paidOn}`
}

function parseKeys(raw: string | null): readonly string[] {
  if (raw === null) return NONE
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value)
      ? value.filter((key): key is string => typeof key === "string")
      : NONE
  } catch {
    return NONE
  }
}

export function readNotPaid(): readonly string[] {
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(NOT_PAID_KEY)
  } catch {
    // Storage disabled
  }
  if (raw !== last.raw) last = { raw, keys: parseKeys(raw) }
  return last.keys
}

/** Keeps or drops one "not paid", and tells every list that shows the suggestion. */
export function setNotPaid(key: string, notPaid: boolean): void {
  const others = readNotPaid().filter((kept) => kept !== key)
  const keys = notPaid ? [...others, key].slice(-MAX_KEPT) : others
  try {
    window.localStorage.setItem(NOT_PAID_KEY, JSON.stringify(keys))
  } catch {
    // Storage disabled or full: the suggestion comes back
  }
  for (const listener of listeners) listener()
}

/** Calls `listener` when a "not paid" changes, here or in another tab. */
export function subscribeNotPaid(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener("storage", listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("storage", listener)
  }
}

/** The row's message for a change that failed. Core's own message is not shown: it is for logs. */
export function markPaidFailureMessage(
  reason: ObligationChangeFailure
): string {
  switch (reason) {
    case "invalid_transition":
      return "This bill was already changed somewhere else. Reload the page."
    case "not_found":
      return "This bill is gone. Reload the page."
    case "unauthenticated":
      return "Sign in again to change this bill."
    case "forbidden":
      return "You do not have access to change bills."
    case "network":
      return "Connection lost, so this may not be saved. Try again."
    default:
      return "Eido could not save this. Try again."
  }
}
