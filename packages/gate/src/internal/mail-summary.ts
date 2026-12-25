import type { GateApprovalAbout } from "@eido/schemas"

/** What an email is, as its own headers say: other people wrote them. */
export type MailSummary = Omit<
  NonNullable<GateApprovalAbout["emails"]>[number],
  "id"
>

/** The schema's limit on a subject and a sender. */
const MAX_HEADER_CHARS = 1000

/** Header values as an approval shows them. A date that is not one is left out. */
export function mailSummary(headers: {
  subject: string | undefined
  from: string | undefined
  date: string | Date | undefined
}): MailSummary {
  const from = headers.from?.trim().slice(0, MAX_HEADER_CHARS)
  const date =
    headers.date === undefined ? undefined : new Date(headers.date).getTime()
  return {
    subject: (headers.subject ?? "").slice(0, MAX_HEADER_CHARS),
    ...(from ? { from } : {}),
    ...(date === undefined || Number.isNaN(date)
      ? {}
      : { date: new Date(date).toISOString() }),
  }
}
