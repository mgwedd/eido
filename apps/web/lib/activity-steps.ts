import { isLapseReason } from "@eido/schemas"
import type { Mark } from "@/components/things/marks"
import type { HistoryEntry } from "@/lib/activity"
import { REJECT_REASONS } from "@/lib/queue/card"
import { lapseStepText } from "@/lib/queue/lapsed"

// One change's steps in words, for its approval and for what eido did.

export type Step = {
  text: string
  mark: Mark
  /** "eido", "your rules" or "you"; absent where the step itself says it. */
  by?: string
  why?: string
}

const STEPS: Readonly<
  Record<HistoryEntry["to"], { text: string; mark: Mark }>
> = {
  proposed: { text: "Asked for", mark: "so" },
  pending: { text: "Waited for you", mark: "so" },
  approved: { text: "Approved", mark: "so" },
  rejected: { text: "Turned down", mark: "past" },
  executed: { text: "Done", mark: "so" },
  failed: { text: "Did not go through", mark: "stopped" },
}

/** Who asked for a change, as the line over its history says it. */
export type Asker = "Claude" | "you" | "eido"

const BY: Readonly<Record<HistoryEntry["actor"], string>> = {
  "data-plane": "eido",
  policy: "your rules",
  approver: "you",
  owner: "you",
  executor: "eido",
  system: "eido",
  gate: "eido",
}

/** What a code in a change's history means. */
const REASONS: Readonly<Record<string, string>> = {
  closed: "You closed this while it waited",
  asks_now: "Your rule now asks you first",
  needs_passkey: "It needs your passkey",
  spoken: "It was said aloud, so it waits for you",
  waits: "It always waits for you",
  already_again: "It was asked for again meanwhile",
  restored: "eido was put back from a backup",
  todo_completed: "Already done in Things",
  todo_canceled: "Already cancelled in Things",
  reminder_completed: "Already done in Apple Reminders",
  owner_resolved_happened: "You said it went through",
  owner_resolved_not_happened: "You said it did not go through",
  ...Object.fromEntries(REJECT_REASONS.map(({ code, label }) => [code, label])),
}

/** Any other code is read out as words; what is words already stays as it is. */
const reasonText = (reason: string): string =>
  lapseStepText(reason) ??
  (Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined) ??
  `Reason: ${/^[a-z]+(?:_[a-z]+)+$/.test(reason) ? reason.replaceAll("_", " ") : reason}`

/**
 * One step of a change. `last` is the newest: a change that waits there still waits. The history
 * itself does not say who asked, so the first step names nobody without `asker`.
 */
export function stepOf(
  { from, to, actor, reason }: HistoryEntry,
  last: boolean,
  asker: Asker | undefined
): Step {
  // The gate records an undo as a move from done to done, under its own name.
  if (from === "executed" && to === "executed")
    return { text: "Undone", mark: "past" }
  if (reason === "edited" && to === "rejected")
    return { text: "Replaced by your edit", mark: "past" }
  if (reason === "edited" && from === null)
    return { text: "Made by your edit", mark: "so" }
  const by = to === "proposed" ? asker : BY[actor]
  return {
    ...(last && to === "pending"
      ? { text: "Waits for you", mark: "waits" }
      : to === "rejected" && isLapseReason(reason)
        ? // Nobody turned it down: its time was up.
          { text: "Lapsed", mark: "past" }
        : STEPS[to]),
    ...(by === undefined ? {} : { by }),
    ...(reason === undefined || reason === "" || reason === "edited"
      ? {}
      : { why: reasonText(reason) }),
  }
}
