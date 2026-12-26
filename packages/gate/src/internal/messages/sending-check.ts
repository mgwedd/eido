import type { DatabaseSync } from "node:sqlite"
import type { GateAuditAction, GateMessagesSetup } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { WriteRefusedError } from "../executor"
import { messagesScriptPath, runPinnedScript } from "./pinned-script"
import type { ScriptRunOptions } from "./pinned-script"

// Whether eido may send texts, known before the first one (ADR 0017). The check runs a pinned
// script that only counts the enabled accounts of Messages: it names no person and sends nothing.
// It makes macOS ask for the Automation permission, the same one a send needs. The outcome is an
// audit row, so it outlives a restart, and a later real send says more than an earlier check.

export const MESSAGES_CHECK_SCRIPT_PATH = messagesScriptPath(
  "messages-check.applescript"
)
export const MESSAGES_CHECK_SCRIPT_SHA256 =
  "1467b40adc1ffcd2d51faab4f439c5eb710290077ff4dc05daa787ac563c5d85"

/** After a check, another press within this time does not run the script again. */
export const CHECK_GAP_MS = 10_000

type SendingState = Pick<GateMessagesSetup, "sending" | "sendsOver">

/** What each recorded outcome of a check says. */
const OUTCOMES = {
  "messages.sending_check.imessage": {
    sending: "ready",
    sendsOver: ["iMessage"],
  },
  "messages.sending_check.sms": { sending: "ready", sendsOver: ["SMS"] },
  "messages.sending_check.imessage_sms": {
    sending: "ready",
    sendsOver: ["iMessage", "SMS"],
  },
  "messages.sending_check.not_allowed": {
    sending: "not_allowed",
    sendsOver: [],
  },
  "messages.sending_check.no_account": { sending: "no_account", sendsOver: [] },
  "messages.sending_check.failed": { sending: "failed", sendsOver: [] },
} as const satisfies Partial<Record<GateAuditAction, SendingState>>

type CheckAction = keyof typeof OUTCOMES

const isCheckAction = (action: string): action is CheckAction =>
  Object.hasOwn(OUTCOMES, action)

/** The outcome of one run of the script, from the two counts it prints. */
async function checkOnce(options: ScriptRunOptions): Promise<CheckAction> {
  let printed: string
  try {
    printed = await runPinnedScript(
      {
        path: MESSAGES_CHECK_SCRIPT_PATH,
        sha256: MESSAGES_CHECK_SCRIPT_SHA256,
      },
      [],
      options
    )
  } catch (error) {
    return error instanceof WriteRefusedError &&
      error.code === "automation_denied"
      ? "messages.sending_check.not_allowed"
      : "messages.sending_check.failed"
  }
  const counts = /^(\d{1,4}) (\d{1,4})$/.exec(printed.trim())
  if (counts === null) return "messages.sending_check.failed"
  const imessage = Number(counts[1]) > 0
  const sms = Number(counts[2]) > 0
  if (imessage)
    return sms
      ? "messages.sending_check.imessage_sms"
      : "messages.sending_check.imessage"
  return sms
    ? "messages.sending_check.sms"
    : "messages.sending_check.no_account"
}

/** Runs the check and records how it ended; never rejects for an outcome of the script. */
export type SendingCheck = () => Promise<void>

/**
 * One check at a time: a press while macOS still asks joins the running one, and a press right
 * after one ended answers from its outcome, so presses do not pile up prompts.
 */
export function createSendingCheck(
  db: DatabaseSync,
  options: ScriptRunOptions = {},
  now: () => number = Date.now
): SendingCheck {
  let running: Promise<void> | undefined
  let endedAt = -Infinity
  return () => {
    if (running !== undefined) return running
    if (now() - endedAt < CHECK_GAP_MS) return Promise.resolve()
    running = checkOnce(options)
      .then((action) => {
        append(db, {
          actor: "owner",
          action,
          target: "messages",
          detailHash: payloadHash(OUTCOMES[action]),
        })
      })
      .finally(() => {
        endedAt = now()
        running = undefined
      })
    return running
  }
}

/** The newest check. Its index is on this exact pattern. */
export const LAST_CHECK_SQL =
  "SELECT seq, action FROM audit_log WHERE action GLOB 'messages.sending_check.*' ORDER BY seq DESC LIMIT 1"

/**
 * What is known about sending: the newest of the last check, the last text that chat.db showed as
 * sent, and the last one that macOS refused. `sendsOver` is always the last check's.
 */
export function sendingState(db: DatabaseSync): SendingState {
  const check = db.prepare(LAST_CHECK_SQL).get()
  const send = db
    .prepare(
      `SELECT a.seq, a.action FROM intents i
       JOIN intent_events e ON e.intent_id = i.id
       JOIN audit_log a ON a.seq = e.audit_seq
       WHERE i.kind = 'messages.send'
         AND a.action IN ('execute', 'execute.failed.automation_denied')
       ORDER BY a.seq DESC LIMIT 1`
    )
    .get()
  const action = String(check?.["action"])
  const checked: SendingState = isCheckAction(action)
    ? { ...OUTCOMES[action], sendsOver: [...OUTCOMES[action].sendsOver] }
    : { sending: "not_checked", sendsOver: [] }
  if (send === undefined || Number(check?.["seq"] ?? 0) > Number(send["seq"]))
    return checked
  return {
    sending: send["action"] === "execute" ? "ready" : "not_allowed",
    sendsOver: checked.sendsOver,
  }
}
