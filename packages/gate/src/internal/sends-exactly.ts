import type { Intent } from "@eido/schemas"
import { payloadHash } from "./canonical"
import { GMAIL_CONNECTOR, gmailSendWriter } from "./gmail-writers"
import { readsAsWritten } from "./mail-read-back"

/**
 * Whether whoever gets this email would read exactly what the owner is shown. The executor sends
 * only one that does, so one that would not is refused before the owner is asked to approve it.
 */
export async function sendsExactly(
  connector: string,
  written: Extract<Intent, { kind: "email.send" }>
): Promise<boolean> {
  if (connector !== GMAIL_CONNECTOR)
    return readsAsWritten({ ...written.args, text: written.args.body })
  const built = await gmailSendWriter.buildRequest(written)
  const back = await gmailSendWriter
    .intentFromRequest(built, connector)
    .catch(() => undefined)
  return back !== undefined && payloadHash(back) === payloadHash(written)
}
