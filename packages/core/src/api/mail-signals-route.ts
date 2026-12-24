import type { DatabaseSync } from "node:sqlite"
import type { CoreApiError, CoreApiMailSignals } from "@eido/schemas"
import { storedSignals } from "../mail/signals"

/** GET /mail/:sha256/signals (#469): the phishing signals stored for one mail message. */
export const MAIL_SIGNALS_PATH = /^\/mail\/([^/]+)\/signals$/

export type MailSignalsRouteResult =
  | { ok: true; body: CoreApiMailSignals }
  | { ok: false; code: CoreApiError["error"]["code"]; message: string }

const SHA256 = /^[0-9a-f]{64}$/

/** Serves the signals of the mail message named by a path that matched MAIL_SIGNALS_PATH. */
export function mailSignalsRoute(
  db: DatabaseSync,
  match: RegExpExecArray
): MailSignalsRouteResult {
  const sha256 = match[1] ?? ""
  if (!SHA256.test(sha256)) {
    return {
      ok: false,
      code: "bad_request",
      message: "sha256 must be 64 lowercase hex characters",
    }
  }
  const stored = db
    .prepare(
      "SELECT 1 FROM documents WHERE sha256 = ? AND mime = 'message/rfc822'"
    )
    .get(sha256)
  if (stored === undefined) {
    return { ok: false, code: "not_found", message: "no such mail message" }
  }
  return { ok: true, body: { signals: storedSignals(db, sha256) } }
}
