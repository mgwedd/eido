import type { GateAccessRules, GateAccessView } from "@eido/schemas"
import { sameRules } from "@/lib/access/draft"

// The editor's state: the rules in force, the draft over them, and the steps to undo.

export type DraftState = {
  /** What the gate last said is in force. */
  view: GateAccessView
  draft: GateAccessRules
  past: readonly GateAccessRules[]
  /** The slider being dragged; its moves are one step to undo. */
  held?: string
}

export type DraftEvent =
  | { type: "edit"; rules: GateAccessRules; hold?: string }
  | { type: "release" }
  | { type: "undo" }
  | { type: "discard" }
  /** The gate answered with new rules. `keep` leaves the draft as it is, to be looked at again. */
  | { type: "adopt"; view: GateAccessView; keep: boolean }

const MOST_STEPS = 60

export const startDraft = (view: GateAccessView): DraftState => ({
  view,
  draft: view.rules,
  past: [],
})

export function nextDraft(state: DraftState, event: DraftEvent): DraftState {
  const { view, draft, past, held } = state
  switch (event.type) {
    case "edit": {
      if (sameRules(event.rules, draft)) return state
      const goesOn = event.hold !== undefined && event.hold === held
      return {
        view,
        draft: event.rules,
        past: goesOn ? past : [...past, draft].slice(-MOST_STEPS),
        ...(event.hold === undefined ? {} : { held: event.hold }),
      }
    }
    case "release":
      return { view, draft, past }
    case "undo": {
      const last = past.at(-1)
      return last === undefined
        ? state
        : { view, draft: last, past: past.slice(0, -1) }
    }
    case "discard":
      return { view, draft: view.rules, past: [...past, draft] }
    case "adopt": {
      if (!event.keep) return startDraft(event.view)
      // What ended since does not come back with a draft from before.
      const { linesOnly } = event.view.rules
      const since = (rules: GateAccessRules): GateAccessRules =>
        linesOnly === undefined ? rules : { ...rules, linesOnly }
      return {
        ...state,
        view: event.view,
        draft: since(draft),
        past: past.map(since),
      }
    }
  }
}
