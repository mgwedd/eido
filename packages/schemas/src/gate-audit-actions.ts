// Every action the gate can write to its audit log, each with the words Activity shows for it.
// `GateAuditAction` is what the gate's `append` accepts, so an action with no label here does not
// compile there. A label says what happened in plain words, never a code; the code stays in the
// opened row.

/**
 * What the background reads look at, by the action of a successful one. A read that did not work
 * has the same action with an outcome after it (`things.read.lists.failed.<code>`).
 */
const READS = {
  "things.read.lists": "Things lists",
  "things.read.items": "a to-do in Things",
  "things.read.projects": "Things projects",
  "things.read.areas": "Things areas",
  "things.read.tags": "Things tags",
  "messages.read.sync": "Messages",
  "messages.read.present": "which texts are still in Messages",
  "messages.read.conversations": "the conversation list in Messages",
  "messages.read.people": "who your open conversations are with",
  "mail.read.folders": "Proton Mail folders",
  "mail.read.state": "Proton Mail for new mail",
  "mail.read.messages": "Proton Mail messages",
  "mail.read.flags": "the unread marks in Proton Mail",
  "mail.read.entries": "who the messages in a Proton Mail folder are from",
  "apple.read.list_calendars": "Apple calendars",
  "apple.read.list_events": "Apple Calendar events",
  "apple.read.list_reminder_lists": "Apple reminder lists",
  "apple.read.list_reminders": "Apple reminders",
  "files.list": "a folder on your Mac",
  "files.read": "a file on your Mac",
  "drive.list": "a shared Proton Drive folder",
  "drive.read": "a file in Proton Drive",
} as const

/** Actions whose whole name is fixed. */
const LABELS = {
  // Changes eido makes, and the way they are decided.
  execute: "Did what was approved or allowed",
  "execute.started": "Started a change",
  "execute.released": "Nothing was sent: the service was not reached",
  "execute.replayed": "Already done, so not done again",
  "execute.outcome_unknown": "Can't tell whether a change went through",
  undo: "Undid a change",
  "undo.started": "Started undoing a change",
  "undo.replayed": "Already undone, so not undone again",
  "undo.outcome_unknown": "Can't tell whether an undo went through",
  "alert.hash_mismatch": "Stopped a change that no longer matched its record",
  "altered.resend_proposed":
    "Put back what you approved, for you to approve again",
  "altered.discarded": "You discarded a change that had been altered",
  "alert.approval_mismatch":
    "Stopped an approval that did not match what was shown",
  "approval.batch": "You approved several changes at once",
  "intent.proposed": "Suggested a change",
  "intent.remote_proposed": "Claude suggested a change",
  "intent.remote_auto": "A change from Claude ran without asking, as you set",
  "intent.email_rule.listed":
    "An email from Claude was let go without asking: you listed who it goes to",
  "intent.email_rule.known_address":
    "An email from Claude was let go without asking: you have approved email to this address before",
  "intent.email_rule.business":
    "An email from Claude was let go without asking: it goes to a business address",
  "intent.remote_policy_tier": "A change from Claude followed your rules",
  "intent.duplicate_proposal": "Suggested again, already waiting for you",
  "intent.tier_escalated": "Held for your approval",
  "intent.transition": "A suggested change moved on",
  "intent.edit_refused": "Your edit was refused",
  "intent.invalid": "Refused a suggestion that was not valid",
  "intent.undo": "Undid a change",
  "mail.sort.list_saved": "Noted which emails you may clear",
  "mail.sort.resumed": "Went on with your inbox after a restart",
  "mail.sort.stopped": "You stopped clearing your inbox",
  "files.create.requested": "Started creating a file",
  "files.create.done": "Created a file",
  "files.create.refused": "File not created",
  "files.move.requested": "Started moving a file",
  "files.move.done": "Moved a file",
  "files.move.refused": "File not moved",
  "files.trash.requested": "Started moving a file to eido's trash",
  "files.trash.done": "Moved a file to eido's trash",
  "files.trash.refused": "File not moved to eido's trash",
  "files.restore.requested": "Started restoring a file",
  "files.restore.done": "Restored a file",
  "files.restore.refused": "File not restored",
  // The network.
  egress_allowed: "Fetched data from a connected service",
  egress_refused: "Blocked a request to a service",
  "inference.remote": "Asked an outside AI",
  "inference.remote.refused": "Did not ask an outside AI",
  "inference.remote.ended": "A question to an outside AI ended",
  "inference.models.listed": "Asked a provider which models your key may use",
  "inference.model.set": "Chose a provider's model",
  "pass.read": "Looked up an AI model key in your password manager",
  // Connectors.
  "connector.connected": "Connected",
  "connector.enable": "You turned a connector on",
  "connector.pinned": "Set up what a connector may do",
  "connector.disabled_auth_failed": "Turned off: sign-in stopped working",
  "connector.disabled_drift": "Turned off: what it can do changed",
  "connector.disabled_outdated": "Turned off: its setup is out of date",
  "connector.disabled_unanchored": "Turned off: its setup must be signed again",
  "connector.disabled_unsigned": "Turned off: its setup was never signed",
  "connector.drift_changed": "What a turned-off connector can do changed again",
  "connector.oauth.started": "Started a Google sign-in",
  "connector.oauth.connected": "Google sign-in finished",
  "connector.oauth.failed": "Google sign-in did not finish",
  "connector.rechecked": "Checked again whether a connector works",
  "connector.pin.set": "You approved the Proton Bridge certificate",
  "connector.secret.set": "You saved a sign-in",
  "connector.secret.deleted": "Deleted a saved sign-in",
  "connector.secret.refused": "A sign-in was refused",
  "connector.secrets.removed": "You removed a connector's saved sign-ins",
  grant_revoked: "Access was withdrawn, so the connector was turned off",
  // Settings.
  "policy.loaded": "eido started with your permission settings",
  "policy.changed": "You changed the permission settings",
  "policy.rejected": "Ignored permission settings that you have not signed",
  "policy.sensitivity.changed": "You changed what counts as sensitive",
  "policy.sensitivity.rejected":
    "Ignored sensitivity settings that you have not signed",
  "owner_config.loaded": "Loaded your addresses and allowed folders",
  "owner_config.reloaded": "Your addresses or allowed folders changed",
  "owner_config.rejected": "Your addresses and folders could not be read",
  "files.roots.changed": "You changed the folders eido may use",
  "drive.folders.changed": "You changed the Proton Drive folders",
  "clean.saved": "You kept the way back for a text you cleaned",
  "clean.deleted": "You deleted a saved cleaned text",
  "clean.restored": "Put the real details back into an answer you pasted",
  "access.rules.changed": "You changed who gets what",
  "access.narrowed": "You took some access away",
  "routines.changed": "You changed your routines",
  "routine.proposed": "A routine suggested a change",
  "routine.suggested": "Claude suggested a routine",
  "routine.suggestion_declined": "You turned down a routine Claude suggested",
  "access.open_refused": "Refused to open access without your passkey",
  "stand_ins.reset": "You gave the people hidden from readers new stand-ins",
  "changes.many": "Many changes in a few minutes, so you were alerted",
  "pass.settings.changed": "You changed the password manager settings",
  "messages.conversations.changed": "You changed the conversations eido reads",
  "messages.sending_check.imessage":
    "Checked sending texts: iMessage is signed in",
  "messages.sending_check.sms": "Checked sending texts: SMS is set up",
  "messages.sending_check.imessage_sms":
    "Checked sending texts: iMessage and SMS are set up",
  "messages.sending_check.not_allowed":
    "Checked sending texts: the Mac does not allow it",
  "messages.sending_check.no_account":
    "Checked sending texts: Messages has no account signed in",
  "messages.sending_check.failed":
    "Checked sending texts: the check did not finish",
  "inference.routes.changed": "You changed which AI models are used",
  "inference.key.set": "You saved an AI model key",
  "inference.key.remove": "You removed an AI model key",
  "inference.ended.dismissed": "You cleared the list of AI routes that ended",
  "settings.tools.changed": "You changed what the chat may do to your settings",
  "settings.tool_call.ok": "The chat used a settings tool",
  "settings.tool_call.proposed": "The chat suggested a settings change",
  "settings.tool_call.refused": "The chat was refused a settings tool",
  "settings.tool_call.invalid": "The chat used a settings tool wrongly",
  "settings.tool_call.error": "A settings tool did not work for the chat",
  "setup.setting.changed": "You changed a setting of eido",
  "setup.repair": "You had eido repair itself",
  // Claude's access to eido.
  "assistant.access.changed": "You changed what Claude can do",
  "assistant.replies.read": "Claude read replies to an email you approved",
  "assistant.replies.steers":
    "A reply Claude read looks written to steer it, so its emails wait for you",
  "assistant.link_token.issued": "Made a new link for Claude",
  "assistant.tool_call.ok": "Claude used eido",
  "assistant.tool_call.refused": "Refused a request from Claude",
  "assistant.tool_call.failed": "A request from Claude did not work",
  "assistant.tool_call.busy": "Claude was told to try again later",
  "assistant.tool_call.rate_limited": "Claude made too many requests",
  "assistant.tool_call.invalid_arguments": "Claude made a request wrongly",
  "assistant.looked.changes": "Claude asked what changed since it last looked",
  // Signing in, passkeys and recovery.
  "session.created": "You signed in",
  "session.logged_out": "You signed out",
  "session.stepped_up": "You confirmed with your passkey",
  "session.elevation_used": "Used your recent passkey confirmation",
  "credential.registered": "A passkey or device was added",
  "credential.register_refused": "Refused to add a passkey or device",
  "credential.revoked": "A passkey or device was removed",
  "credential.revoke_refused": "Refused to remove a passkey or device",
  "enrolment_code.issued": "Made a code to add a device",
  "enrolment_code.issue_refused": "Refused to make a code to add a device",
  "enrolment_code.consumed": "A code to add a device was used",
  "enrolment_code.refused": "A code to add a device was refused",
  "recovery_key.issued": "Made a new recovery key",
  "recovery.started": "Account recovery started",
  "recovery.start_refused": "Refused to start account recovery",
  "recovery.completed": "Account recovery finished",
  "recovery.complete_refused": "Refused to finish account recovery",
  "recovery.cancelled": "You cancelled an account recovery",
  "control.restored":
    "eido was restored from a backup, and what waited was let go",
  "control.epoch_established": "Signed settings were started afresh",
  "control.keychain_locked": "The Mac's keychain was locked",
  "control.keychain_lock_cleared": "The Mac's keychain was unlocked",
  // When eido was away.
  "outage.stopped": "eido was stopped for a while",
  "outage.mac_restarted": "eido was away while the Mac was off or restarting",
  "outage.crashed": "eido stopped unexpectedly for a while",
  "outage.mac_asleep": "eido was away while the Mac was asleep",
  "outage.relay_unreachable": "Claude could not reach eido for a while",
  // Updates of eido itself.
  "update.approved": "You approved an update of eido",
  "update.refused": "An update of eido was not started",
  "update.installed": "A new version of eido was installed",
  "update.went_back":
    "An update of eido did not start, so eido went back to the version before it",
  // Notifications.
  "push.registered": "Notifications were turned on for a device",
  "push.removed": "Notifications were turned off for a device",
  "push.apns_registered": "Notifications were turned on for the app",
  "push.apns_removed": "Notifications were turned off for the app",
  // Changes in eido's own records, and sensitive use of them.
  "audit.profile.entity.create": "Added an entity",
  "audit.profile.entity.update": "Changed an entity",
  "audit.profile.entity.delete": "Deleted an entity",
  "audit.profile.account.assign": "Assigned an account to an entity",
  "audit.profile.account.unassign": "Took an account off an entity",
  "audit.profile.defaultEntity": "Changed the default entity",
  "audit.ledger.obligation.done": "Marked something as done",
  "audit.ledger.obligation.resolve": "Settled something that was due",
  "audit.ledger.obligation.reopen": "Reopened something that was due",
  "audit.access.document_open": "Viewed document",
  "audit.access.inference_use": "Local inference used",
  "audit.access.content_copy": "Copied text",
  "audit.access.instruction_change": "Updated assistant instructions",
} as const

/** Actions that end in a code the gate may add to; the label covers every code. */
const FAMILIES = {
  "execute.refused.": "Not done",
  "execute.failed.": "Did not work",
  "undo.refused.": "Not undone",
  "undo.failed.": "Undo did not work",
  "altered.resend_refused.": "Did not put back what you approved",
  "altered.discard_refused.": "Nothing to discard",
  "approval.refused.": "Your approval was refused",
  "approval.batch_refused.": "Approving several changes was refused",
  "approval.reject_refused.": "Your rejection was refused",
  "intent.request_refused.": "Refused a suggestion",
  "audit.request_refused.": "Refused a record for this log",
  "routine.refused.": "A step of a routine did not run",
  "session.login_refused.": "A sign-in was refused",
  "session.step_up_refused.": "A passkey confirmation was refused",
  "assistant.tool_call.": "Claude asked for something",
  "assistant.tool_call.withheld.": "Kept something private from Claude",
  "assistant.looked.": "Claude looked at some of your data",
  "egress_allowed.failed.": "A connected service answered with an error",
} as const

/** What a notification was about, by the middle of its action. */
const PUSH_SUBJECTS = {
  "": "approvals waiting",
  execution_: "a change that did not run",
  connector_: "a connector that stopped",
  changes_: "many changes in a few minutes",
  recovery_: "account recovery",
  routine_result_: "a routine that has something to show",
  routine_not_run_: "a routine that did not run",
  probe_: "a delivery test",
  apns_pending_: "approvals waiting",
  apns_execution_: "a change that did not run",
  apns_connector_: "a connector that stopped",
  apns_changes_: "many changes in a few minutes",
  apns_recovery_: "account recovery",
  apns_routine_result_: "a routine that has something to show",
  apns_routine_not_run_: "a routine that did not run",
} as const

type ReadAction = keyof typeof READS
type PushSubject = keyof typeof PUSH_SUBJECTS

/** The tail of a notification's action: how the send ended, with the push service's status. */
export type GatePushOutcome =
  | "refused_egress"
  | "unavailable"
  | `${"sent" | "failed" | "gone"}.${number | "error"}`

/** How a background read that brought nothing back ended, as the tail of its action. */
export type GateReadOutcome =
  `${"failed" | "refused"}.${string}` | "refused" | "not_found"

/** The actions the gate may write. An action that is not one of these has no label. */
export type GateAuditAction =
  | keyof typeof LABELS
  | `${keyof typeof FAMILIES}${string}`
  | ReadAction
  | `${ReadAction}.${GateReadOutcome}`
  | `push.${PushSubject}${GatePushOutcome}`

/** Codes at the end of an action that say why in a way the owner can use. */
const REASONS: Readonly<Record<string, string>> = {
  account: "there is no account it can send from",
  auth_failed: "sign-in no longer works",
  automation_denied: "the Mac does not allow it",
  asks_now: "your rules now ask you first",
  busy: "too many reads at once",
  closed: "your rules no longer let it be done",
  connection: "the connection it needs is off or not answering",
  connector_backoff: "waiting before trying again after errors",
  connector_disabled: "the connector is turned off",
  connector_misconfigured: "the connector is not set up",
  connector_open: "waiting before trying again after errors",
  connector_unavailable: "the connector is turned off or not set up",
  limit: "it had run too often that day",
  item_changed: "the item changed in Things since eido changed it",
  item_unreadable: "eido could not read the item in Things",
  mailbox_refused: "the mailbox refused it",
  missing_approval: "it was not approved",
  needs_passkey: "it takes your passkey",
  nothing_to_undo: "there was nothing left to undo",
  no_full_disk_access: "the Mac does not allow it",
  old_text_not_kept: "what stood there could not be kept for Undo",
  outcome_unresolved: "an earlier try may have gone through",
  passed: "its time had passed",
  permission_denied: "the Mac does not allow it",
  rules: "your rules do not let it be done",
  session_unavailable: "the Mac was signed out or its helper was not running",
  stopped: "you changed or stopped the routine",
  things_unavailable: "Things did not answer",
  unverified: "the signed settings could not be checked",
}

/** The value of `action` in a table, for its own keys only. */
function own(
  table: Readonly<Record<string, string>>,
  action: string
): string | undefined {
  return Object.hasOwn(table, action) ? table[action] : undefined
}

/** The label with the reason its action ends in, when the owner can use that reason. */
function withReason(label: string, action: string): string {
  const reason = own(REASONS, action.slice(action.lastIndexOf(".") + 1))
  return reason === undefined ? label : `${label}: ${reason}`
}

const PUSH = /^push\.([a-z_]*?)(sent|failed|gone|refused_egress|unavailable)\b/

function readLabel(action: string): string | undefined {
  const read = own(READS, action)
  if (read !== undefined)
    return action === "mail.read.state" || action === "messages.read.present"
      ? `Checked ${read}`
      : `Read ${read}`
  const failed = /^(.+?)\.(?:failed\b|refused\b|not_found$)/.exec(action)?.[1]
  const wanted = failed === undefined ? undefined : own(READS, failed)
  if (failed === undefined || wanted === undefined) return undefined
  if (action.endsWith(".not_found")) return `Looked for ${wanted}, not found`
  return withReason(
    failed === "mail.read.state" || failed === "messages.read.present"
      ? `Couldn't check ${wanted}`
      : `Couldn't read ${wanted}`,
    action
  )
}

/**
 * What an audit action means, in plain words. Undefined for an action this version does not know,
 * such as one a newer gate wrote.
 */
export function gateAuditActionLabel(action: string): string | undefined {
  const fixed = own(LABELS, action) ?? readLabel(action)
  if (fixed !== undefined) return fixed
  const push = PUSH.exec(action)
  const subject = push === null ? undefined : own(PUSH_SUBJECTS, push[1] ?? "")
  if (subject !== undefined)
    return push?.[2] === "sent"
      ? `Sent a notification about ${subject}`
      : `Couldn't send a notification about ${subject}`
  const family = Object.keys(FAMILIES)
    .filter((prefix) => action.startsWith(prefix))
    .sort((a, b) => b.length - a.length)[0]
  const label = family === undefined ? undefined : own(FAMILIES, family)
  return label === undefined ? undefined : withReason(label, action)
}

/**
 * The rows the `actions` view of the audit page leaves out: background reads that worked, requests
 * to a connected service that it answered, and how a question to an outside AI ended, which the row
 * of the question says itself. A read that was refused or failed is another action and stays in.
 * `things.read.items.not_found` is Things answering that a to-do is gone.
 *
 * The gate's partial index `audit_log_actions` holds exactly the other rows. A change here needs a
 * migration that builds the index again; a gate test fails until it has one.
 */
export const GATE_AUDIT_READ_ACTIONS: readonly GateAuditAction[] = [
  ...(Object.keys(READS) as ReadAction[]),
  "things.read.items.not_found",
  "egress_allowed",
  "inference.remote.ended",
]
