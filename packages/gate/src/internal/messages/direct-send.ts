import type { MessagesReaderConfig } from "./config"
import { messagesScriptPath, runPinnedScript } from "./pinned-script"
import type { ScriptRunOptions } from "./pinned-script"
import type { MessagesScriptSender } from "./send"

// The send on the login stack (ADR 0017, "Amendment: the login stack"): there is no session
// bridge, because the gate itself runs as the owner, so the gate runs the pinned send script. The
// script is the same bytes the bridge pins.

export const MESSAGES_SEND_SCRIPT_PATH = messagesScriptPath(
  "messages-send.applescript"
)
/** The same pin as `MessagesSendScript.sha256` in apps/helper. */
export const MESSAGES_SEND_SCRIPT_SHA256 =
  "387526c39caa6f37f470968027c025d3cfa75da7d2ee5f6c797d18bb9d174643"

/** Runs the pinned send script once. */
export function directMessagesSender(
  options: ScriptRunOptions = {}
): MessagesScriptSender {
  return async ({ to, service, text }) => {
    await runPinnedScript(
      { path: MESSAGES_SEND_SCRIPT_PATH, sha256: MESSAGES_SEND_SCRIPT_SHA256 },
      [to, service, text],
      options
    )
  }
}

/**
 * Whether the gate runs the Messages scripts itself: only where the gate is the owner, so the
 * reader's owner uid is the gate's own, and no session bridge is configured. Under the plane split
 * the gate has another uid and no login session, so it sends through the bridge or not at all.
 */
export function runsMessagesScripts(
  config: { sessionBridge?: unknown; messagesReader?: MessagesReaderConfig },
  uid: number | undefined = process.getuid?.()
): boolean {
  return (
    config.sessionBridge === undefined &&
    config.messagesReader !== undefined &&
    config.messagesReader.ownerUid === uid
  )
}
