// Which senders are a mailbox nobody sits behind, or a role or service address rather than a
// person (#1411). Used only for senders the owner has never written to, and on top of the
// list, auto-submitted, precedence and no-reply checks, which apply to everyone.

/** Words that, as the whole local part or one `.`, `-` or `_` piece of it, name a role. */
const ROLE_WORDS: ReadonlySet<string> = new Set([
  "account",
  "accounts",
  "admin",
  "alert",
  "alerts",
  "auto",
  "autoconfirm",
  "automated",
  "billing",
  "bounce",
  "bounces",
  "confirm",
  "confirmation",
  "confirmations",
  "deals",
  "delivery",
  "donotreply",
  "feedback",
  "help",
  "helpdesk",
  "info",
  "invoice",
  "invoices",
  "invoicing",
  "mailer",
  "marketing",
  "membership",
  "news",
  "newsletter",
  "newsletters",
  "noreply",
  "notification",
  "notifications",
  "notify",
  "offers",
  "order",
  "orders",
  "orderupdate",
  "orderupdates",
  "payment",
  "payments",
  "postmaster",
  "promo",
  "promotions",
  "receipt",
  "receipts",
  "reply",
  "rewards",
  "sales",
  "security",
  "service",
  "services",
  "shipment",
  "shipping",
  "statement",
  "statements",
  "support",
  "survey",
  "system",
  "team",
  "tracking",
  "update",
  "updates",
])

/** Subdomain labels that services send bulk and transactional mail from. */
const BULK_LABEL =
  /^(e|em\d*|email|mail|mailer|mg|mailgun|sg|sendgrid|send|t|txn|transactional|messaging|comms|news|newsletter|marketing|promo|info|reply|bounce|bounces|notify|notification|notifications|alerts|updates)$/

export function looksLikeRoleSender(address: string): boolean {
  const at = address.lastIndexOf("@")
  // The part after a plus is a tag on the same mailbox.
  const local = address.slice(0, at).trim().toLowerCase().split("+")[0] ?? ""
  if (
    ROLE_WORDS.has(local.replace(/[._-]/g, "")) ||
    local.split(/[._-]/).some((piece) => ROLE_WORDS.has(piece))
  )
    return true
  // Only what sits above the registered domain: `mail.example` is a company, not a subdomain.
  return address
    .slice(at + 1)
    .toLowerCase()
    .split(".")
    .slice(0, -2)
    .some((label) => BULK_LABEL.test(label))
}
