export type Mailbox = { name?: string; address: string }

export type ParsedAttachment = {
  filename: string
  mime: string
  content: Uint8Array
}

export type ParsedMessage = {
  messageId?: string
  inReplyTo?: string
  references: string[]
  subject: string
  date?: string
  /** Everyone in every From header: a mail can carry several, and each can hold a list. */
  from: Mailbox[]
  /** The same for Sender, which names who sent a mail for someone else. */
  sender: Mailbox[]
  replyTo: Mailbox[]
  to: Mailbox[]
  cc: Mailbox[]
  bcc: Mailbox[]
  /** Mail headers used for deterministic delivery automation filtering. */
  listUnsubscribe: boolean
  autoSubmitted?: string
  precedence?: string
  /** The topmost Authentication-Results header and those right under it, top first. */
  authenticationResults: string[]
  /** Every Received header, top first: the last server to take the mail in wrote the first one. */
  received: string[]
  /** Every X-Pm-Origin header. Proton says there whether a mail came from another Proton account. */
  protonOrigin: string[]
  /** The HTML part as sent, for link checks only; never indexed. */
  html?: string
  /** The text part when there is one, otherwise the HTML part reduced to text. */
  text: string
  /** The subject or the text held characters that hide text, which are in neither of them now. */
  hiddenText: boolean
  attachments: ParsedAttachment[]
}
