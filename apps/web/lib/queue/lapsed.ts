// The words for a proposal that lapsed: its time was up before it was decided, or before it ran.
import {
  LAPSE_REASONS,
  isFinalLapse,
  isLapseReason,
  type GatePendingIntentList,
} from "@eido/schemas"
import { formatDayTime } from "@/lib/activity"
import type { ApprovalFailure } from "@/lib/approval/sign"
import { daysUntil } from "@/lib/today-due-soon"
import { clockTime, dayIn, weekdayOf } from "@/lib/today-events"

export type LapsedIntent = NonNullable<GatePendingIntentList["lapsed"]>[number]

/** "Lapses Saturday, 3:10 PM" within the week, "Lapses Dec 30, 3:10 PM" after it. */
export function lapsesText(lapsesAt: string, now: Date): string {
  const at = new Date(lapsesAt)
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions()
  const day = dayIn(at, timeZone)
  const days = daysUntil(day, now)
  if (days < 1 || days > 6)
    return `Lapses ${formatDayTime(lapsesAt, now).replace(/^Today/, "today")}`
  return `Lapses ${days === 1 ? "tomorrow" : weekdayOf(day)}, ${clockTime(at, timeZone)}`
}

/** "Lapsed. It waited too long. Nothing was done.", from the gate's sentence or its reason. */
export const lapsedText = (why: string): string =>
  `Lapsed. ${why.replace(/\.$/, "")}. Nothing was done.`

/** What the gate's reason for a step in a change's history means, when it is one about a lapse. */
export function lapseStepText(reason: string | undefined): string | undefined {
  if (reason === "renewed") return "You asked for it again"
  return isLapseReason(reason) ? LAPSE_REASONS[reason] : undefined
}

/** Whether one that lapsed can be put up again, by the gate's sentence for why it did. */
export const canProposeAgain = (why: string): boolean =>
  !Object.entries(LAPSE_REASONS).some(
    ([reason, words]) =>
      words === why.replace(/\.$/, "") &&
      isLapseReason(reason) &&
      isFinalLapse(reason)
  )

/** Why putting one up again did not work. */
export function againFailureText({ code, message }: ApprovalFailure): string {
  switch (code) {
    case "already_decided":
      return "It was already proposed again."
    case "lapsed":
      return `It can't be proposed again. ${message.replace(/\.?$/, ".")}`
    case "forbidden":
      return "Not proposed. Your access rules no longer let this be done."
    case "unavailable":
      return "Not proposed. eido couldn't read Messages. Try again."
    case "network":
      return "Can't reach your Mac. Try again."
    default:
      return "Couldn't propose it again. Try again."
  }
}
