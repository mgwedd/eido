import { keepAccessDraft } from "@/lib/access/kept-draft"
import { clearCachedTransactions } from "@/lib/transactions"
import { clearDraft } from "@/lib/file-roots-draft"
import { clearMessagesDraft } from "@/lib/messages-draft"
import { clearTextDrafts } from "@/lib/text-draft"

/**
 * Removes the user data this browser keeps between visits (the SimpleFIN transaction list in
 * localStorage, the edited file-roots and Messages lists, the text typed in Ask and the request
 * box and the unsaved access rules in sessionStorage). Run on sign-out, lock and session expiry so
 * a shared or lost phone does not hold the previous session's data. A session that only ran out
 * leaves the unsaved access rules in the tab (`ranOut`), so that they are there after signing in.
 */
export function clearUserCaches({ ranOut = false } = {}): void {
  clearCachedTransactions()
  clearDraft()
  clearMessagesDraft()
  clearTextDrafts()
  if (!ranOut) keepAccessDraft(undefined)
}
