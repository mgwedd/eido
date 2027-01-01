import { LAPSE_REASONS, isLapseReason } from "@eido/schemas"
import type { Mark } from "@/components/things/marks"
import type { HistoryEntry } from "@/lib/activity"
import { REJECT_REASONS } from "@/lib/queue/card"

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
export type Asker = "Claude" | "you" | "eido" | "your routine"

const BY: Readonly<Record<HistoryEntry["actor"], string>> = {
  "data-plane": "eido",
  policy: "your rules",
  approver: "you",
  owner: "you",
  executor: "eido",
  system: "eido",
  gate: "eido",
}

const NOT_SET_UP = "eido is not set up to do this"
const FILES_FAILED = "Your Mac could not change the file"
const ITEM_CHANGED = "It had changed since"
const NOT_UNDERSTOOD = "Your Mac did not accept the request"

/**
 * What a code in a change's history means: every one the gate writes there
 * (`packages/gate/src/internal/intents.ts`, `executor.ts` and what they call).
 */
const REASONS: Readonly<Record<string, string>> = {
  ...LAPSE_REASONS,
  restored: "eido was put back from a backup",
  renewed: "You asked for it again",
  resent: "You sent it again as you had approved it",
  closed: "You closed this while it waited",
  asks_now: "Your rule now asks you first",
  needs_passkey: "It needs your passkey",
  spoken: "It was said aloud, so it waits for you",
  waits: "It always waits for you",
  already_again: "It was asked for again meanwhile",
  todo_completed: "Already done in Things",
  todo_canceled: "Already cancelled in Things",
  reminder_completed: "Already done in Apple Reminders",
  owner_resolved_happened: "You said it went through",
  owner_resolved_not_happened: "You said it did not go through",
  // Not allowed, or nothing here can do it.
  unknown_kind: NOT_SET_UP,
  no_operation: NOT_SET_UP,
  ambiguous_operation: NOT_SET_UP,
  no_writer: NOT_SET_UP,
  manifest_forbidden: "The app's connection does not allow it",
  connector_disabled: "The app's connection was off",
  root_not_allowed: "eido may not change that folder",
  event_not_found: "The event was not found",
  conversation_not_allowed: "eido may not write to that conversation",
  conversation_not_found: "The conversation was not found",
  conversation_not_direct: "The conversation is a group",
  participants_changed: "The people in the conversation had changed",
  service_changed: "The conversation had moved between iMessage and SMS",
  approval_mismatch: "It was not what you were shown",
  // Approved, and it did not go through.
  hash_mismatch: "It was not what was approved",
  not_started: "It never began to run",
  connector_unavailable: "The app's connection was off or not answering",
  changed_during_execution: "Its record changed while it ran",
  upstream_error: "The app did not confirm it",
  undelivered: "Messages could not deliver it",
  sender_changed: "The account it is sent from had changed",
  message_id_shared: "Several emails share its id",
  event_changed: ITEM_CHANGED,
  item_changed: ITEM_CHANGED,
  item_unreadable: "The item could not be read",
  old_text_not_kept: "What it said before could not be kept for an undo",
  automation_denied: "Your Mac does not let eido use the app",
  unknown_script: NOT_UNDERSTOOD,
  unknown_op: NOT_UNDERSTOOD,
  invalid_request: NOT_UNDERSTOOD,
  invalid_inverse: "How to undo it was not kept",
  file_exists: "Something with that name was already there",
  file_not_found: "The file was no longer there",
  file_content_changed: "The file had changed since",
  file_root_changed: "The allowed folder was moved or replaced",
  file_root_not_approved: "eido may not change that folder",
  file_invalid_path: "The place it names is no place for a file",
  file_not_a_directory: "The place it names is no folder",
  file_symlink: "The file is only a link to another",
  file_bad_request: FILES_FAILED,
  file_io: FILES_FAILED,
  file_unsupported: FILES_FAILED,
  file_helper_failed: FILES_FAILED,
  ...Object.fromEntries(REJECT_REASONS.map(({ code, label }) => [code, label])),
}

/** Any other code is read out as words; what is words already stays as it is. */
const reasonText = (reason: string): string =>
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
  // The gate records an undo as a move from done to done, and one that failed with its reason.
  const undo = from === "executed" && to === "executed"
  if (undo && reason === "undone") return { text: "Undone", mark: "past" }
  // The request went out and nothing says what came of it.
  if (reason === "outcome_unknown")
    return {
      text: undo ? "May not have been undone" : "May not have gone through",
      mark: "stopped",
    }
  if (reason === "altered_discarded")
    return { text: "Discarded", mark: "past", by: BY[actor] }
  if (reason === "edited" && to === "rejected")
    return { text: "Replaced by your edit", mark: "past" }
  if (reason === "edited" && from === null)
    return { text: "Made by your edit", mark: "so" }
  const by = to === "proposed" ? asker : BY[actor]
  return {
    ...(undo
      ? { text: "Could not be undone", mark: "stopped" }
      : last && to === "pending"
        ? { text: "Waits for you", mark: "waits" }
        : to === "rejected" && isLapseReason(reason)
          ? { text: "Lapsed", mark: "past" }
          : to === "rejected" && actor === "system"
            ? { text: "Let go", mark: "past" }
            : STEPS[to]),
    ...(by === undefined ? {} : { by }),
    ...(reason === undefined || reason === "" || reason === "edited"
      ? {}
      : { why: reasonText(reason) }),
  }
}
