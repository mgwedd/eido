import type { DatabaseSync } from "node:sqlite"
import type { ExtractedFields } from "@eido/schemas"

/** What tells one ask from another. */
type Ask = {
  party: string | null
  amount: string | null
  due: string | null
  reference: string | null
}

const folded = (text: string): string =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")

const words = (value: unknown): string | null => {
  const text = typeof value === "string" ? folded(value) : ""
  return text === "" ? null : text
}

function askOf(fields: ExtractedFields): Ask {
  const { party, amount, due_date: due, reference_number: reference } = fields
  return {
    party: words(party?.raw),
    amount:
      amount?.status === "parsed"
        ? `${String(amount.value.amount_minor)} ${amount.value.currency}`
        : null,
    due: due?.status === "parsed" ? due.value : null,
    reference: words(reference?.raw),
  }
}

const agree = (a: string | null, b: string | null): boolean =>
  a !== null && a === b
const differ = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a !== b

/** "Northlight Electric" and "Northlight Electric Co." are one party. */
const sameParty = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && (a.startsWith(b) || b.startsWith(a))

/**
 * Whether two asks are one: the same amount on the same day, or the same party with one of the two
 * the same and the other not known to differ. Two different reference numbers are two asks.
 */
function sameAsk(a: Ask, b: Ask): boolean {
  if (differ(a.reference, b.reference)) return false
  const amount = agree(a.amount, b.amount)
  const due = agree(a.due, b.due)
  if (amount && due) return true
  return (
    sameParty(a.party, b.party) &&
    ((amount && !differ(a.due, b.due)) || (due && !differ(a.amount, b.amount)))
  )
}

/**
 * Whether another document of the same entity already gave the ledger this ask, whatever the owner
 * did with it since. For a document that is read late: the bill it holds may have come in again as
 * a reminder and been settled, and must not open a second time.
 */
export function askedBefore(
  db: DatabaseSync,
  doc: { docId: string; entityId: string; schema: string },
  fields: ExtractedFields
): boolean {
  const ask = askOf(fields)
  return db
    .prepare(
      `SELECT json_extract(e.fields_json, '$.party.raw') AS party,
              json_extract(e.fields_json, '$.amount.value.amount_minor') || ' ' ||
                json_extract(e.fields_json, '$.amount.value.currency') AS amount,
              json_extract(e.fields_json, '$.due_date.value') AS due,
              json_extract(e.fields_json, '$.reference_number.raw') AS reference
       FROM extractions e JOIN documents d ON d.sha256 = e.doc_id
       WHERE e.status = 'extracted' AND e.schema = ? AND e.doc_id <> ? AND d.entity_id = ?`
    )
    .all(doc.schema, doc.docId, doc.entityId)
    .some((row) =>
      sameAsk(ask, {
        party: words(row["party"]),
        amount: typeof row["amount"] === "string" ? row["amount"] : null,
        due: typeof row["due"] === "string" ? row["due"] : null,
        reference: words(row["reference"]),
      })
    )
}
