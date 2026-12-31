import {
  ACCESS_HIDES,
  joinReading,
  noWider,
  repliesSentence,
  type AccessHide,
  type EmailRepliesChoice,
  type GatePrepareApproval,
} from "@eido/schemas"

// How much of the replies to an email the assistant that proposed it hears (ADR 0026). The owner
// sets it on the approval card, and signs it with the email. The words are those of the access rules.

/** The most the owner's rules leave of the replies, as the gate says it. */
export type RepliesMost = GatePrepareApproval["repliesMost"]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isHide = (value: unknown): value is AccessHide =>
  ACCESS_HIDES.some((kind) => kind === value)

/** The choice in a payload's `replies`, or undefined for anything else. */
export function repliesChoice(value: unknown): EmailRepliesChoice | undefined {
  if (!isRecord(value)) return undefined
  const { see, hide, days } = value
  return typeof see === "number" &&
    typeof days === "number" &&
    Array.isArray(hide) &&
    hide.every(isHide)
    ? { see, hide, days }
    : undefined
}

/** The choice an email asks the owner to sign, by its whole payload. */
export function repliesIn(payload: string): EmailRepliesChoice | undefined {
  try {
    const whole: unknown = JSON.parse(payload)
    return isRecord(whole) && whole["kind"] === "email.send"
      ? repliesChoice(whole["replies"])
      : undefined
  } catch {
    return undefined
  }
}

const isSame = (a: EmailRepliesChoice, b: EmailRepliesChoice): boolean =>
  a.see === b.see && a.hide.length === b.hide.length && noWider(a, b)

/** The owner's pick, or undefined when it is what the email says already. */
export const changedReplies = (
  proposed: EmailRepliesChoice | undefined,
  picked: EmailRepliesChoice | undefined
): EmailRepliesChoice | undefined =>
  proposed === undefined || picked === undefined || isSame(proposed, picked)
    ? undefined
    : picked

const timeOf = ({ days }: EmailRepliesChoice): string =>
  `for ${String(days)} days after it is sent`

export const repliesWords = (
  party: string,
  choice: EmailRepliesChoice
): string => repliesSentence(party, choice, timeOf(choice))

/** What the owner's rules make of a choice, when that is less than it says. */
export function repliesLess(
  party: string,
  choice: EmailRepliesChoice,
  most: RepliesMost
): string | undefined {
  if (most === undefined || noWider(choice, most)) return undefined
  const { see, hide } = joinReading(choice, most)
  const given = { see, hide: [...hide], days: choice.days }
  return `Your rules allow less. ${repliesWords(party, given)}`
}
