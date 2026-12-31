import Foundation

/// What a row of the record means, in plain words, for every action the gate writes. The words are
/// the web app's (`gate-audit-actions.ts`), so a row reads the same on both.
enum ActivityWords {
    /// What a row says happened: the gate's own sentence when it sent one, else the action's label.
    static func title(_ entry: ActivityEntry) -> String { entry.description.map(ApprovalText.line) ?? label(entry.action) }

    /// An action this version has no words for, which only a newer gate writes, is read out as words.
    static func label(_ action: String) -> String {
        if let known = labels[action] ?? readLabel(action) ?? pushLabel(action) { return known }
        if let family = families.keys.filter({ action.hasPrefix($0) }).max(by: { $0.count < $1.count }),
           let words = families[family] {
            return withReason(words, action)
        }
        let words = action.replacingOccurrences(of: "[._]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    /// A background read that worked, a request a connected service answered, or the end of a question
    /// to an outside AI, which the row of the question says itself.
    static func isRead(_ action: String) -> Bool {
        reads[action] != nil || action == "things.read.items.not_found" || action == "egress_allowed"
            || action == "inference.remote.ended"
    }

    /// Something that did not match what it should, rather than an ordinary refusal.
    static func isAlert(_ action: String) -> Bool { action.hasPrefix("alert.") || action.contains("mismatch") }

    static func isRefusal(_ action: String) -> Bool {
        ["refus", "reject", "invalid", "forbidden", "disabled_"].contains { action.contains($0) }
    }

    /// The connector a row is about, where its words do not name it already.
    static func connector(_ entry: ActivityEntry) -> String? {
        guard entry.action.hasPrefix("connector.") || entry.action.hasPrefix("egress_")
                || entry.action == "grant_revoked"
        else { return nil }
        return KnownConnector.name(entry.target)
    }

    /// What a change or a to-do is called, on screen. Nil when it has no name.
    static func name(_ title: String?) -> String? { title.flatMap { $0.isEmpty ? nil : ApprovalText.line($0) } }

    /// What a kind of change does, for one that has no title of its own.
    static func kind(_ kind: String) -> String { kinds[kind] ?? "A change" }

    private static let kinds: [String: String] = [
        "email.draft": "Save an email draft",
        "email.label": "Label email",
        "email.archive": "Archive email",
        "email.markRead": "Mark email read",
        "email.send": "Send an email",
        "email.reply": "Reply to an email",
        "email.forward": "Forward an email",
        "email.trash": "Move email to the trash",
        "email.untrash": "Restore email from the trash",
        "calendar.create": "Send an invitation",
        "calendar.edit": "Change an event",
        "calendar.delete": "Cancel an event",
        "reminder.create": "Add a reminder",
        "apple.event_create": "Add an event",
        "apple.event_update": "Change an event",
        "apple.reminder_create": "Add a reminder",
        "apple.reminder_complete": "Complete a reminder",
        "things.add_todo": "Add a to-do",
        "things.update_todo": "Change a to-do",
        "things.schedule_todo": "Schedule a to-do",
        "things.complete_todo": "Complete a to-do",
        "things.cancel_todo": "Cancel a to-do",
        "things.add_project": "Add a project",
        "file.create": "Create a file",
        "file.rename": "Rename a file",
        "file.move": "Move a file",
        "file.delete": "Move a file to the trash",
        "messages.send": "Send a text",
        "confirm.field": "Confirm a detail",
    ]

    /// Whether the kind sends an email, whose Sent folder says if it went out.
    static func sendsEmail(_ kind: String) -> Bool { ["email.send", "email.reply", "email.forward"].contains(kind) }

    /// Whether the kind reaches other people, so that not running means nothing was sent.
    static func sends(_ kind: String) -> Bool {
        sendsEmail(kind) || kind == "messages.send" || kind.hasPrefix("calendar.")
    }

    /// What became of a to-do in Things since. Nil while it is open.
    static func settled(_ todo: ActivityTodo?) -> String? {
        switch todo?.status {
        case "completed": "Already completed in Things"
        case "canceled": "Already cancelled in Things"
        case "gone": "No longer an open to-do in Things"
        default: nil
        }
    }

    private static func withReason(_ words: String, _ action: String) -> String {
        guard let code = action.split(separator: ".").last, let reason = reasons[String(code)] else { return words }
        return "\(words): \(reason)"
    }

    /// The label of a background read, and of one that brought nothing back.
    private static func readLabel(_ action: String) -> String? {
        if let what = reads[action] { return (isCheck(action) ? "Checked " : "Read ") + what }
        guard let read = reads.keys.filter({ action.hasPrefix($0 + ".") }).max(by: { $0.count < $1.count }),
              let what = reads[read]
        else { return nil }
        let ending = action.dropFirst(read.count + 1)
        if ending == "not_found" { return "Looked for \(what), not found" }
        guard ending.hasPrefix("failed") || ending.hasPrefix("refused") else { return nil }
        return withReason((isCheck(read) ? "Couldn't check " : "Couldn't read ") + what, action)
    }

    private static func isCheck(_ read: String) -> Bool { read == "mail.read.state" || read == "messages.read.present" }

    private static func pushLabel(_ action: String) -> String? {
        guard action.hasPrefix("push.") else { return nil }
        let name = action.dropFirst("push.".count)
        let endings = ["sent", "failed", "gone", "refused_egress", "unavailable"]
        for (subject, words) in pushSubjects where subject.isEmpty || name.hasPrefix(subject) {
            let ending = name.dropFirst(subject.count).split(separator: ".").first.map(String.init) ?? ""
            guard endings.contains(ending) else { continue }
            return ending == "sent"
                ? "Sent a notification about \(words)" : "Couldn't send a notification about \(words)"
        }
        return nil
    }

    private static let reads: [String: String] = [
        "things.read.lists": "Things lists",
        "things.read.items": "a to-do in Things",
        "things.read.projects": "Things projects",
        "things.read.areas": "Things areas",
        "things.read.tags": "Things tags",
        "messages.read.sync": "Messages",
        "messages.read.present": "which texts are still in Messages",
        "messages.read.conversations": "the conversation list in Messages",
        "mail.read.folders": "Proton Mail folders",
        "mail.read.state": "Proton Mail for new mail",
        "mail.read.messages": "Proton Mail messages",
        "messages.read.people": "who your open conversations are with",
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
    ]

    private static let labels: [String: String] = [
        "execute": "Did what was approved or allowed",
        "execute.started": "Started a change",
        "execute.replayed": "Already done, so not done again",
        "execute.outcome_unknown": "Can't tell whether a change went through",
        "undo": "Undid a change",
        "undo.started": "Started undoing a change",
        "undo.replayed": "Already undone, so not undone again",
        "undo.outcome_unknown": "Can't tell whether an undo went through",
        "alert.hash_mismatch": "Stopped a change that no longer matched its record",
        "alert.approval_mismatch": "Stopped an approval that did not match what was shown",
        "approval.batch": "You approved several changes at once",
        "altered.resend_proposed": "Put back what you approved, for you to approve again",
        "altered.discarded": "You discarded a change that had been altered",
        "intent.proposed": "Suggested a change",
        "intent.remote_proposed": "Claude suggested a change",
        "intent.remote_auto": "A change from Claude ran without asking, as you set",
        "intent.email_rule.listed": "An email from Claude was let go without asking: you listed who it goes to",
        "intent.email_rule.known_address": "An email from Claude was let go without asking: you have approved email to this address before",
        "intent.email_rule.business": "An email from Claude was let go without asking: it goes to a business address",
        "intent.remote_policy_tier": "A change from Claude followed your rules",
        "intent.duplicate_proposal": "Suggested again, already waiting for you",
        "intent.tier_escalated": "Held for your approval",
        "intent.transition": "A suggested change moved on",
        "intent.edit_refused": "Your edit was refused",
        "intent.invalid": "Refused a suggestion that was not valid",
        "intent.undo": "Undid a change",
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
        "egress_allowed": "Fetched data from a connected service",
        "egress_refused": "Blocked a request to a service",
        "inference.remote": "Asked an outside AI",
        "execute.released": "Nothing was sent: the service was not reached",
        "mail.sort.list_saved": "Noted which emails you may clear",
        "mail.sort.resumed": "Went on with your inbox after a restart",
        "mail.sort.stopped": "You stopped clearing your inbox",
        "inference.remote.refused": "Did not ask an outside AI",
        "inference.remote.ended": "A question to an outside AI ended",
        "inference.models.listed": "Asked a provider which models your key may use",
        "inference.model.set": "Chose a provider's model",
        "stand_ins.reset": "You gave the people hidden from readers new stand-ins",
        "messages.sending_check.imessage": "Checked sending texts: iMessage is signed in",
        "messages.sending_check.sms": "Checked sending texts: SMS is set up",
        "messages.sending_check.imessage_sms": "Checked sending texts: iMessage and SMS are set up",
        "messages.sending_check.not_allowed": "Checked sending texts: the Mac does not allow it",
        "messages.sending_check.no_account": "Checked sending texts: Messages has no account signed in",
        "messages.sending_check.failed": "Checked sending texts: the check did not finish",
        "inference.ended.dismissed": "You cleared the list of AI routes that ended",
        "assistant.replies.read": "Claude read replies to an email you approved",
        "assistant.replies.steers": "A reply Claude read looks written to steer it, so its emails wait for you",
        "assistant.looked.changes": "Claude asked what changed since it last looked",
        "control.restored": "eido was restored from a backup, and what waited was let go",
        "outage.stopped": "eido was stopped for a while",
        "outage.mac_restarted": "eido was away while the Mac was off or restarting",
        "outage.crashed": "eido stopped unexpectedly for a while",
        "outage.mac_asleep": "eido was away while the Mac was asleep",
        "outage.relay_unreachable": "Claude could not reach eido for a while",
        "pass.read": "Looked up an AI model key in your password manager",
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
        "grant_revoked": "Access was withdrawn, so the connector was turned off",
        "policy.loaded": "eido started with your permission settings",
        "policy.changed": "You changed the permission settings",
        "policy.rejected": "Ignored permission settings that you have not signed",
        "access.rules.changed": "You changed who gets what",
        "access.narrowed": "You took some access away",
        "routines.changed": "You changed your routines",
        "routine.proposed": "A routine suggested a change",
        "routine.suggested": "Claude suggested a routine",
        "routine.suggestion_declined": "You turned down a routine Claude suggested",
        "access.open_refused": "Refused to open access without your passkey",
        "changes.many": "Many changes in a few minutes, so you were alerted",
        "policy.sensitivity.changed": "You changed what counts as sensitive",
        "policy.sensitivity.rejected": "Ignored sensitivity settings that you have not signed",
        "owner_config.loaded": "Loaded your addresses and allowed folders",
        "owner_config.reloaded": "Your addresses or allowed folders changed",
        "owner_config.rejected": "Your addresses and folders could not be read",
        "files.roots.changed": "You changed the folders eido may use",
        "drive.folders.changed": "You changed the Proton Drive folders",
        "pass.settings.changed": "You changed the password manager settings",
        "messages.conversations.changed": "You changed the conversations eido reads",
        "inference.routes.changed": "You changed which AI models are used",
        "inference.key.set": "You saved an AI model key",
        "inference.key.remove": "You removed an AI model key",
        "settings.tools.changed": "You changed what the chat may do to your settings",
        "settings.tool_call.ok": "The chat used a settings tool",
        "settings.tool_call.proposed": "The chat suggested a settings change",
        "settings.tool_call.refused": "The chat was refused a settings tool",
        "settings.tool_call.invalid": "The chat used a settings tool wrongly",
        "settings.tool_call.error": "A settings tool did not work for the chat",
        "setup.setting.changed": "You changed a setting of eido",
        "setup.repair": "You had eido repair itself",
        "assistant.access.changed": "You changed what Claude can do",
        "assistant.link_token.issued": "Made a new link for Claude",
        "assistant.tool_call.ok": "Claude used eido",
        "assistant.tool_call.refused": "Refused a request from Claude",
        "assistant.tool_call.failed": "A request from Claude did not work",
        "assistant.tool_call.busy": "Claude was told to try again later",
        "assistant.tool_call.rate_limited": "Claude made too many requests",
        "assistant.tool_call.invalid_arguments": "Claude made a request wrongly",
        "clean.saved": "You kept the way back for a text you cleaned",
        "clean.deleted": "You deleted a saved cleaned text",
        "clean.restored": "Put the real details back into an answer you pasted",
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
        "control.epoch_established": "Signed settings were started afresh",
        "control.keychain_locked": "The Mac's keychain was locked",
        "control.keychain_lock_cleared": "The Mac's keychain was unlocked",
        "update.approved": "You approved an update of eido",
        "update.refused": "An update of eido was not started",
        "update.installed": "A new version of eido was installed",
        "update.went_back": "An update of eido did not start, so eido went back to the version before it",
        "push.registered": "Notifications were turned on for a device",
        "push.removed": "Notifications were turned off for a device",
        "push.apns_registered": "Notifications were turned on for the app",
        "push.apns_removed": "Notifications were turned off for the app",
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
    ]

    private static let families: [String: String] = [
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
    ]

    private static let pushSubjects: [String: String] = [
        "": "approvals waiting",
        "execution_": "a change that did not run",
        "connector_": "a connector that stopped",
        "recovery_": "account recovery",
        "changes_": "many changes in a few minutes",
        "routine_result_": "a routine that has something to show",
        "routine_not_run_": "a routine that did not run",
        "probe_": "a delivery test",
        "apns_pending_": "approvals waiting",
        "apns_execution_": "a change that did not run",
        "apns_connector_": "a connector that stopped",
        "apns_recovery_": "account recovery",
        "apns_changes_": "many changes in a few minutes",
        "apns_routine_result_": "a routine that has something to show",
        "apns_routine_not_run_": "a routine that did not run",
    ]

    private static let reasons: [String: String] = [
        "already_again": "it was asked for again meanwhile",
        "asks_now": "your rules now ask you first",
        "closed": "your rules no longer let it be done",
        "needs_passkey": "it takes your passkey",
        "account": "there is no account it can send from",
        "connection": "the connection it needs is off or not answering",
        "limit": "it had run too often that day",
        "mailbox_refused": "the mailbox refused it",
        "nothing_to_undo": "there was nothing left to undo",
        "passed": "its time had passed",
        "rules": "your rules do not let it be done",
        "stopped": "you changed or stopped the routine",
        "auth_failed": "sign-in no longer works",
        "automation_denied": "the Mac does not allow it",
        "busy": "too many reads at once",
        "connector_backoff": "waiting before trying again after errors",
        "connector_disabled": "the connector is turned off",
        "connector_misconfigured": "the connector is not set up",
        "connector_open": "waiting before trying again after errors",
        "connector_unavailable": "the connector is turned off or not set up",
        "item_changed": "the item changed in Things since eido changed it",
        "item_unreadable": "eido could not read the item in Things",
        "missing_approval": "it was not approved",
        "no_full_disk_access": "the Mac does not allow it",
        "old_text_not_kept": "what stood there could not be kept for Undo",
        "outcome_unresolved": "an earlier try may have gone through",
        "permission_denied": "the Mac does not allow it",
        "session_unavailable": "the Mac was signed out or its helper was not running",
        "things_unavailable": "Things did not answer",
        "unverified": "the signed settings could not be checked",
    ]
}
