import type { PasswordTidyRequest, PasswordTidyResponse } from "@eido/schemas"
import { passwordMessage } from "../access/passwords"
import { proposeForMail } from "./mail-route"
import type { MailDeps, Result } from "./mail-route"

/**
 * Proposes to archive or trash the mail a password was found in, once the owner has moved it to
 * their password manager. Core names the message, not the caller, and the owner approves it.
 */
export async function passwordTidyRoute(
  deps: Pick<MailDeps, "db" | "gate">,
  { documentId, act }: PasswordTidyRequest
): Promise<Result<PasswordTidyResponse>> {
  const message = passwordMessage(deps.db, documentId)
  if (message?.acts.includes(act) !== true)
    return {
      ok: false,
      code: "not_found",
      message: `nothing of this item to ${act}`,
    }
  const { connector, messageId, sha256 } = message
  return proposeForMail(
    deps,
    {
      kind: act === "archive" ? "email.archive" : "email.trash",
      args: { messageIds: [messageId] },
      connector,
    },
    [sha256]
  )
}
