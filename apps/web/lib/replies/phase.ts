import {
  LAPSE_REASONS,
  isLapseReason,
  type CoreApiMailLiveIntent,
  type GateIntentHistory,
} from "@eido/schemas"
import type { Mark } from "@/components/things/marks"
import { lapsedText } from "@/lib/queue/lapsed"
import type { Execution, Held, Message } from "@/lib/replies/approve"

/** How an approved reply ended. `unconfirmed`: approved, with no word yet that it ran. */
export type End =
  "sent" | "saved" | "refused" | "failed" | "unknown" | "unconfirmed"

/** The intent's kind, when core or the gate said it. */
export type Kind = string | undefined

/** Where the reply of one conversation stands. */
export type Phase =
  /** The owner's to write. `over` is an intent that is finished with, which core may still name. */
  | { step: "write"; note: string | null; over?: string }
  /** Something is on its way; `held` is what it is about, when that is on screen. */
  | { step: "working"; label: string; held: Held | null }
  /** The gate holds a reply; `held` is what it says, once read. */
  | {
      step: "held"
      intentId: string
      kind: Kind
      held: Held | null
      note: string | null
    }
  /** The gate holds one that could not be read, so nothing can be signed from here. */
  | { step: "unread"; intentId: string; kind: Kind; note: string }
  | Done

export interface Done {
  step: "done"
  intentId: string
  kind: Kind
  end: End
  to: string | null
}

export const WRITE = { step: "write", note: null } as const satisfies Phase

/** "Sent" and "saved" only for a write the gate reports as executed. */
export function endOf(kind: Message["kind"], execution: Execution): End {
  if (execution === undefined || execution === "running") return "unconfirmed"
  if (execution !== "executed") return execution
  return kind === "email.draft" ? "saved" : "sent"
}

const endOfKind = (kind: Kind): End =>
  kind === undefined ? "unconfirmed" : kind === "email.draft" ? "saved" : "sent"

/** What an intent the gate has means here, before its payload is read. */
export function phaseOfIntent({
  intentId,
  kind,
  state,
}: {
  intentId: string
  /** Core may not say it; then an executed one is never called sent. */
  kind?: Kind
  state: CoreApiMailLiveIntent["state"]
}): Phase {
  switch (state) {
    case "proposed":
    case "pending":
      return { step: "held", intentId, kind, held: null, note: null }
    case "approved":
      return { step: "done", intentId, kind, end: "unconfirmed", to: null }
    case "executed":
      return { step: "done", intentId, kind, end: endOfKind(kind), to: null }
    case "rejected":
    case "failed":
      return WRITE
  }
}

/** What a step taken here left behind. */
export interface Local {
  phase: Phase
  /** The list was read again since. */
  reread: boolean
}

/**
 * Where a reply stands, from what was done here and what core last said the gate holds. A list read
 * before the step says less than the step; one read after it says more, except that core gives no
 * word at all when the gate is slow, and may have asked before the step ended.
 */
export function phaseNow(
  local: Local | undefined,
  live: CoreApiMailLiveIntent | null
): Phase {
  const told = live === null ? WRITE : phaseOfIntent(live)
  if (local === undefined) return told
  const { phase, reread } = local
  if (!reread || phase.step === "working") return phase
  if (live === null)
    // A saved draft that was thrown away leaves the conversation open for another.
    return phase.step === "done" && phase.end === "saved" ? told : phase
  const about = phase.step === "write" ? phase.over : phase.intentId
  if (about !== live.intentId) return told
  switch (phase.step) {
    case "write":
      return phase
    case "done":
      return told.step === "done" && isOpenEnded(phase.end) ? told : phase
    default:
      return told.step === "held" ? phase : told
  }
}

/** The gate may still say how these ended. */
export const isOpenEnded = (end: End): boolean =>
  end === "unconfirmed" || end === "unknown"

/** What the gate's own history of an intent says about an end that was not confirmed. */
export function phaseFromHistory(
  phase: Done,
  history: GateIntentHistory
): Phase {
  const last = history.entries.at(-1)
  switch (last?.to) {
    case "executed":
      return { ...phase, end: endOfKind(phase.kind) }
    case "failed":
      return { ...phase, end: "failed" }
    case "rejected":
      return {
        step: "write",
        note: isLapseReason(last.reason)
          ? lapsedText(LAPSE_REASONS[last.reason])
          : null,
        over: phase.intentId,
      }
    default:
      return phase
  }
}

/** A reply that went out leaves nothing for the owner to do. */
export const isAnswered = (phase: Phase): boolean =>
  phase.step === "done" && phase.end === "sent"

/** The line from the owner to them: solid only once it is there. */
export function markOf(phase: Phase): Mark {
  if (phase.step !== "done") return "waits"
  switch (phase.end) {
    case "sent":
      return "so"
    case "refused":
    case "failed":
      return "stopped"
    default:
      return "waits"
  }
}

/** What a row says in place of how long someone has waited; null while it is only owed. */
export function phaseWord(phase: Phase): string | null {
  if (phase.step === "held" || phase.step === "unread")
    return "waits for your OK"
  if (phase.step !== "done") return null
  switch (phase.end) {
    case "sent":
      return "sent"
    case "saved":
      return "draft saved"
    case "refused":
    case "failed":
      return "not sent"
    default:
      return "not confirmed"
  }
}

export function endText({ end, to, kind }: Done): string {
  const nothing =
    kind === "email.draft" ? "Nothing was saved." : "Nothing was sent."
  switch (end) {
    case "sent":
      return to === null ? "Sent." : `Sent to ${to}.`
    case "saved":
      return "Saved as a draft in your mailbox."
    case "refused":
      return `eido did not do it. ${nothing}`
    case "failed":
      return `This failed. ${nothing}`
    case "unknown":
      return "eido can't tell whether this went out. Check the conversation before you write again."
    case "unconfirmed":
      return "Approved. Not confirmed yet."
  }
}
