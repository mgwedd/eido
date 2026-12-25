import { isDateTime } from "@eido/schemas"
import type { GateApprovalAbout } from "@eido/schemas"

/** What an email is, as its own headers say: other people wrote them. */
export type MailSummary = Omit<
  NonNullable<GateApprovalAbout["emails"]>[number],
  "id"
>

/** The schema's limit on a subject and a sender. */
const MAX_HEADER_CHARS = 1000

/** The date as an approval holds it, or undefined for one that is none or outside years 0 to 9999. */
function dateTime(date: string | Date): string | undefined {
  const at = new Date(date)
  const iso = Number.isNaN(at.getTime()) ? "" : at.toISOString()
  return isDateTime(iso) ? iso : undefined
}

/** Header values as an approval shows them. A date it can't hold is left out. */
export function mailSummary(headers: {
  subject: string | undefined
  from: string | undefined
  date: string | Date | undefined
}): MailSummary {
  const from = headers.from?.trim().slice(0, MAX_HEADER_CHARS)
  const date = headers.date === undefined ? undefined : dateTime(headers.date)
  return {
    subject: (headers.subject ?? "").slice(0, MAX_HEADER_CHARS),
    ...(from ? { from } : {}),
    ...(date === undefined ? {} : { date }),
  }
}
