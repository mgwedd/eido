import { clearCachedTransactions } from "@/lib/transactions"
import { clearDraft } from "@/lib/file-roots-draft"
import { clearMessagesDraft } from "@/lib/messages-draft"
import { clearTextDrafts } from "@/lib/text-draft"

/**
 * Removes the user data this browser keeps between visits (the SimpleFIN transaction list in
 * localStorage, the edited file-roots and Messages lists and the text typed in Ask and the request
 * box in sessionStorage). Run on sign-out,
 * lock and session expiry so a shared or lost phone does not hold the previous session's data.
 */
export function clearUserCaches(): void {
  clearCachedTransactions()
  clearDraft()
  clearMessagesDraft()
  clearTextDrafts()
}
