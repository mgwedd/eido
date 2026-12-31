import type { DatabaseSync } from "node:sqlite"
import { noWider } from "@eido/schemas"
import type { AccessHide, EmailRepliesChoice, Intent } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { decideItem } from "../decisions/places"
import type { StepRules } from "../decisions/places"

// What an email says of its replies before it is sent (ADR 0026): how much a remote assistant asks
// to hear, whether the owner's rules give as much already, and whether a reply it read stands in the
// way of letting its next email go. What is heard once an email went is in listening.ts.

type EmailSend = Extract<Intent, { kind: "email.send" }>

/** How long the replies to an email are heard after it was sent. The card says it. */
export const REPLIES_DAYS = 30
/** What an assistant can ask for. The owner can make it more or less on the card. */
export const REPLIES_ASKS = {
  count: 5,
  summary: 45,
  every_word: 100,
} as const satisfies Record<string, number>
export type RepliesAsk = keyof typeof REPLIES_ASKS

/** Hidden unless the owner says otherwise on the card: what the dial hides from a summary. */
const HIDDEN_AT_FIRST: readonly AccessHide[] = [
  "numbers",
  "sensitive",
  "contact",
  "amounts",
]

/** `people` when the owner's rules hide people in the mail that the party gets as it is. */
export const repliesAsked = (
  ask: RepliesAsk,
  people: boolean
): EmailRepliesChoice => ({
  see: REPLIES_ASKS[ask],
  hide: [...HIDDEN_AT_FIRST, ...(people ? (["people"] as const) : [])],
  days: REPLIES_DAYS,
})

/** Everyone an email goes to, in lower case, each once. */
export const peopleOf = ({ to, cc = [], bcc = [] }: EmailSend["args"]) => [
  ...new Set([...to, ...cc, ...bcc].map((address) => address.toLowerCase())),
]

/** The kinds of sender someone is once the email to them went, from what the gate knows. */
export const kindsOf = (
  address: string,
  senderKinds: StepRules["senderKinds"]
) => (senderKinds === undefined ? {} : { senderKinds: senderKinds(address) })

/**
 * Whether the rules in force give the party this much of any reply from these people already, so
 * that asking for it opens nothing. A topic nobody judged yet counts as one that closes.
 */
export function rulesGive(
  { layers, senderKinds }: StepRules,
  party: string,
  email: EmailSend
): boolean {
  const { replies } = email
  return (
    replies === undefined ||
    peopleOf(email.args).every((address) =>
      noWider(
        replies,
        decideItem(layers, party, {
          area: "email",
          facts: { addresses: [address], ...kindsOf(address, senderKinds) },
        })
      )
    )
  )
}

const STEERS = "assistant.replies.steers"

const steered = (party: string): string => payloadHash({ party })

/** Notes that a party was given a reply that looks written to steer it. */
export const markSteering = (
  db: DatabaseSync,
  party: string,
  conversation: string
): void => {
  append(db, {
    actor: "gate",
    action: STEERS,
    target: conversation,
    detailHash: steered(party),
  })
}

/** Whether a party was given such a reply after `since`. */
export const readSteeringSince = (
  db: DatabaseSync,
  party: string,
  since: string
): boolean =>
  db
    .prepare(
      "SELECT 1 FROM audit_log WHERE action = ? AND detail_hash = ? AND ts > ? LIMIT 1"
    )
    .get(STEERS, steered(party), since) !== undefined
