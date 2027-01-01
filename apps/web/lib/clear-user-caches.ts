import { keepAccessDraft } from "@/lib/access/kept-draft"
import { clearCachedTransactions } from "@/lib/transactions"
import { clearOpenCards } from "@/lib/open-cards"
import { clearDraft } from "@/lib/file-roots-draft"
import { clearMessagesDraft } from "@/lib/messages-draft"
import { clearChosenManager } from "@/lib/passwords"
import { clearTextDrafts } from "@/lib/text-draft"

/**
 * Removes the user data this browser keeps between visits (the SimpleFIN transaction list and which
 * password manager was picked in localStorage, and in sessionStorage the edited file-roots and
 * Messages lists, the text typed in the chat and in replies, the unsaved access rules, and which
 * cards are open). Run on sign-out, lock and session expiry so a shared or lost phone does not hold
 * the previous session's data.
 *
 * `keepWork` is for a session that ran out in this tab: what the owner typed and had open there
 * waits for them to sign in again. Only this tab has it, and it goes when the tab does.
 */
export function clearUserCaches({ keepWork = false } = {}): void {
  clearCachedTransactions()
  clearChosenManager()
  if (keepWork) return
  clearDraft()
  clearMessagesDraft()
  clearTextDrafts()
  clearOpenCards()
  keepAccessDraft(undefined)
}
