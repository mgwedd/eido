import Foundation

/// What a change that did not complete says, and what the owner can do about it. The rules and the
/// reasons are the web app's (`exec-outcome.ts`, `not-run-copy.ts`).
struct ActivityIssue: Equatable, Sendable {
    /// The one thing that can still be done here.
    enum Remedy: Equatable, Sendable {
        /// Its approval still stands and nothing was sent, so it can run now.
        case tryAgain
        /// Only the owner can say whether it happened.
        case sayWhether
        /// It was altered after it was approved: do the approved one, or let it go.
        case settleAltered
        /// It is over. The words say what to do instead.
        case nothing
    }

    /// A few words for a row: "Did not run".
    let label: String
    let text: String
    let remedy: Remedy
    /// The connector whose connection has to be put right first.
    let connection: String?

    /// One that only the owner can answer waits for them. Any other has stopped.
    var state: FlowState { remedy == .sayWhether ? .waiting : .stopped }

    init(_ item: ActivityNotRun) {
        remedy = Self.remedy(item)
        guard !item.isAltered else {
            label = "Blocked, it had been altered"
            text = "It changed after you approved it. \(Self.nothingHappened(item.kind))"
            connection = nil
            return
        }
        let place = Self.place(item)
        if item.ending == .unknown {
            label = "May not have gone through"
            text = Self.unknown(item, place: place)
            connection = nil
            return
        }
        let reason = Self.reason(item.code, place: place)
        label = item.code == "not_started" || item.ending == .refused ? "Did not run" : "Did not go through"
        text = reason?.text ?? Self.otherwise(item.ending, place: place)
        connection = reason?.needs == .connector ? item.connector : reason?.needs?.fixed
    }

    /// The page of the web app with the rule that stopped it, for a change that a rule stopped.
    static func rulePage(_ item: ActivityNotRun) -> String? {
        guard ["closed", "asks_now"].contains(item.code), !item.isAltered, let area = accessArea(item.kind)
        else { return nil }
        // Only for these can Claude have asked, and it can have for each.
        let isClaudes = item.kind.hasPrefix("things.")
            || ["email.send", "apple.event_create", "apple.event_update", "apple.reminder_create",
                "apple.reminder_complete"].contains(item.kind)
        return "/?open=access&thing=area:\(area)&party=\(isClaudes ? "claude" : "eido")"
    }

    /// The part of the rules that decides about a kind of change.
    static func accessArea(_ kind: String) -> String? {
        switch kind {
        case "messages.send": "texts"
        case "confirm.field": "docs"
        case "reminder.create", "apple.reminder_create", "apple.reminder_complete": "todos"
        case "apple.event_create", "apple.event_update": "calendar"
        case _ where kind.hasPrefix("email."): "email"
        case _ where kind.hasPrefix("calendar."): "calendar"
        case _ where kind.hasPrefix("things."): "todos"
        case _ where kind.hasPrefix("file."): "docs"
        default: nil
        }
    }

    static func remedy(_ item: ActivityNotRun) -> Remedy {
        if item.isAltered { return .settleAltered }
        switch item.ending {
        // It ran without asking, and would not any more: another try is refused too.
        case .refused where item.code == "asks_now": return .nothing
        case .refused: return .tryAgain
        case .failed: return .nothing
        // The gate closed this one itself before it could learn more, so it takes no answer.
        case .unknown: return item.code == "changed_during_execution" ? .nothing : .sayWhether
        }
    }

    /// How long a change that did not go through asks for the owner, after its last try.
    static let asksFor: TimeInterval = 7 * 24 * 60 * 60

    /// The changes that still need the owner: one only they can answer for, until they do, and any
    /// other for a week. A failed change has no button that ends it, so time does.
    static func needingOwner(_ items: [ActivityNotRun], now: Date) -> [ActivityNotRun] {
        items.filter { item in
            if remedy(item) == .sayWhether { return true }
            guard let at = ISODate.parse(item.at) else { return true }
            return now.timeIntervalSince(at) < asksFor
        }
    }

    static func nothingHappened(_ kind: String) -> String {
        ActivityWords.sends(kind) ? "Nothing was sent." : "Nothing was changed."
    }

    /// Where the change was going, by name.
    static func place(_ item: ActivityNotRun) -> String {
        if item.kind.hasPrefix("file.") { return "the folder" }
        return item.connector.map(ActivityWords.place) ?? "the app it was for"
    }

    private static func unknown(_ item: ActivityNotRun, place: String) -> String {
        let email = ActivityWords.sendsEmail(item.kind)
        if remedy(item) == .nothing {
            return "This may have gone through, but eido could not record it. "
                + "Check \(email ? "Sent in \(place)" : place). Eido won't do it again."
        }
        return email
            ? "Eido can't tell whether this email was sent. Look in Sent in \(place), then say which. Eido won't send it again."
            : "Eido can't tell whether this went through. Check \(place), then say which. Eido won't do it again."
    }

    private static func otherwise(_ ending: ActivityOutcome, place: String) -> String {
        ending == .refused
            ? "Eido would not run it, so nothing was sent. Try again, or ask for it again."
            : "It did not go through. Check \(place) before you ask again."
    }

    /// What has to be put right on the Connections screen before it can work.
    private enum Needs: Equatable {
        case connector, folders, conversations

        var fixed: String? {
            switch self {
            case .connector: nil
            case .folders: "files"
            case .conversations: "messages"
            }
        }
    }

    private struct Reason {
        let text: String
        var needs: Needs?
    }

    /// Every code the gate leaves on a change that did not run. A refused one can be tried again,
    /// since its approval still stands; a failed one is over, so its step is to ask again.
    private static func reason(_ code: String, place: String) -> Reason? {
        switch code {
        case "not_started":
            Reason(text: "Approved, but it never ran. Nothing was sent. Try again to run it now.")
        case "asks_now":
            Reason(text: "Your rules now ask you first, so it did not run. Ask for it again, then approve it.")
        case "closed":
            Reason(text: "Your rules no longer let this be done, so it was let go. Nothing was done.")
        case "already_again":
            Reason(text: "It was asked for again meanwhile, so this one was not sent.")
        case "session_unavailable":
            Reason(text: "Your Mac was signed out, so nothing was sent. Sign in there, then try again.")
        case "connector_unavailable":
            Reason(text: "\(place) was off or paused, so nothing was sent. Check its connection, then try again.",
                   needs: .connector)
        case "connector_misconfigured":
            Reason(text: "\(place) is not fully set up on your Mac, so nothing was sent. Check its connection, then try again.",
                   needs: .connector)
        case "unknown_writer":
            Reason(text: "Eido is not set up to do this with \(place). Nothing was sent. Check its connection, then try again.",
                   needs: .connector)
        case "file_helper_unavailable":
            Reason(text: "Changing files is not set up on your Mac. Nothing changed. Check Local folders, then try again.",
                   needs: .folders)
        case "root_not_allowed":
            Reason(text: "Eido may not change that folder. Nothing changed. Allow the folder, then try again.",
                   needs: .folders)
        case "missing_approval":
            Reason(text: "The passkey that approved it no longer counts, so nothing was sent. Ask for it again and approve it with a current passkey.")
        case "invalid_restore_source":
            Reason(text: "Eido could not match this to the message it moved to the trash. Nothing was sent. Restore the message in \(place).")
        case "item_changed":
            Reason(text: "The item changed in \(place) after you approved this, so eido left it alone. Ask for the change again.")
        case "old_text_not_kept":
            Reason(text: "eido could not keep what stood there, so it changed nothing. Make this change yourself in \(place).")
        case "event_changed":
            Reason(text: "The event changed after you approved this, so eido left it alone. Ask for the change again.")
        case "automation_denied":
            Reason(text: "Your Mac does not let eido use \(place), so nothing was sent. Allow it under Automation in Privacy & Security on the Mac, then ask again.")
        case "conversation_not_allowed":
            Reason(text: "Eido may not write to that conversation. Nothing was sent. Allow the conversation, then ask again.",
                   needs: .conversations)
        case "conversation_not_found":
            Reason(text: "The conversation is no longer in Messages, so nothing was sent. Send it yourself in Messages.")
        case "conversation_not_direct":
            Reason(text: "Eido writes to one person at a time, and this is a group. Nothing was sent. Send it yourself in Messages.")
        case "participants_changed":
            Reason(text: "The people in the conversation changed after you approved this, so nothing was sent. Ask for it again.")
        case "service_changed":
            Reason(text: "The conversation switched between iMessage and SMS after you approved this, so nothing was sent. Ask for it again.")
        case "sender_changed":
            Reason(text: "The account it sends from changed since you approved it, so nothing was sent. Ask for it again.")
        case "bad_recipient":
            Reason(text: "One of the people it goes to was not a single email address, so nothing was sent. Ask for it again.")
        case "undelivered":
            Reason(text: "Messages tried to send it and could not deliver it. Try again in Messages.")
        case "unknown_script", "unknown_op":
            Reason(text: "The helper on your Mac did not know this request, so nothing was sent. Update eido on the Mac, then ask again.")
        case "invalid_request":
            Reason(text: "Your Mac did not accept the request, so nothing was sent. Ask for it again, or do it yourself in \(place).")
        case "upstream_error":
            Reason(text: "\(place) did not confirm it. Check there before you ask again.")
        case "file_exists":
            Reason(text: "Something with that name is already there, so nothing changed. Ask again with another name.")
        case "file_not_found":
            Reason(text: "The file or its folder is no longer there, so nothing changed. Ask again with where it is now.")
        case "file_content_changed":
            Reason(text: "The file changed after you approved this, so eido left it alone. Ask for the change again.")
        case "file_root_changed":
            Reason(text: "The allowed folder was moved or replaced, so nothing changed. Allow it again, then ask again.",
                   needs: .folders)
        case "file_root_not_approved":
            Reason(text: "Eido may not change that folder. Nothing changed. Allow the folder, then ask again.",
                   needs: .folders)
        default: nil
        }
    }
}
