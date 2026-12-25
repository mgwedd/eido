import { clearCachedTransactions } from "@/lib/transactions"
import { clearOpenCards } from "@/lib/open-cards"
import { clearDraft } from "@/lib/file-roots-draft"
import { clearMessagesDraft } from "@/lib/messages-draft"
import { clearChosenManager } from "@/lib/passwords"
import { clearTextDrafts } from "@/lib/text-draft"

/**
 * Removes the user data this browser keeps between visits (the SimpleFIN transaction list and which
 * password manager was picked in localStorage, and in sessionStorage the edited file-roots and
 * Messages lists, the text typed in the chat and which cards are open in it). Run on sign-out, lock
 * and session expiry so a shared or lost phone does not hold the previous session's data.
 */
export function clearUserCaches(): void {
  clearCachedTransactions()
  clearDraft()
  clearMessagesDraft()
  clearTextDrafts()
  clearOpenCards()
  clearChosenManager()
}
