import {
  validateGateMessagesAllowlist,
  type GateMessagesAllowlist,
} from "@eido/schemas"

const DRAFT_KEY = "eido.messages.draft"

// The page-lifetime copy: client navigation keeps it when storage is blocked, and a reload of
// the tab finds the stored one.
let kept: GateMessagesAllowlist | undefined

/** Keeps the edited allowed list in this tab: it is the pending change until signed or cancelled. */
export function saveMessagesDraft(list: GateMessagesAllowlist): void {
  kept = list
  try {
    window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(list))
  } catch {
    // Blocked storage: the page-lifetime copy still carries it to review.
  }
}

function stored(): GateMessagesAllowlist | undefined {
  try {
    const text = window.sessionStorage.getItem(DRAFT_KEY)
    if (text === null) return undefined
    const checked = validateGateMessagesAllowlist(JSON.parse(text))
    return checked.ok ? checked.value : undefined
  } catch {
    return undefined
  }
}

/** The list kept for review, parsed with the schema; undefined when none or unreadable. */
export function readMessagesDraft(): GateMessagesAllowlist | undefined {
  return stored() ?? kept
}

export function clearMessagesDraft(): void {
  kept = undefined
  try {
    window.sessionStorage.removeItem(DRAFT_KEY)
  } catch {
    // Blocked storage holds nothing to clear.
  }
}
