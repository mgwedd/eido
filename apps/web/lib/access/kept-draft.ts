import { validateGateAccessValue, type GateAccessValue } from "@eido/schemas"

const DRAFT_KEY = "eido.access.draft"

// The page-lifetime copy: it carries the draft when storage is blocked, and a reload of the tab
// finds the stored one. Null once it was read and there is none.
let kept: GateAccessValue | null | undefined

/**
 * Keeps unsaved access rules in this tab, with the hash of the rules they were made over, until
 * they are saved or discarded: the card can fold and the session can end before that.
 */
export function keepAccessDraft(value: GateAccessValue | undefined): void {
  kept = value ?? null
  try {
    if (value === undefined) window.sessionStorage.removeItem(DRAFT_KEY)
    else window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(value))
  } catch {
    // Blocked storage: the page-lifetime copy still carries it.
  }
}

function stored(): GateAccessValue | null {
  try {
    const text = window.sessionStorage.getItem(DRAFT_KEY)
    if (text === null) return null
    const checked = validateGateAccessValue(JSON.parse(text))
    return checked.ok ? checked.value : null
  } catch {
    return null
  }
}

/** The unsaved rules this tab keeps, checked like any others. Undefined when there are none. */
export function readAccessDraft(): GateAccessValue | undefined {
  kept ??= stored()
  return kept ?? undefined
}
