import Foundation
import Observation
import SwiftUI

/// Items that hold a password someone wrote down (`PasswordNotice`). Never the password itself.
struct PasswordNotice: Decodable, Equatable, Sendable {
    struct Item: Decodable, Equatable, Identifiable, Sendable {
        let documentId: String
        let source: String
        let title: String?

        var id: String { documentId }
    }

    /// `seen` puts these away, `off` stops looking out for passwords, `on` starts again.
    enum Answer: String, Encodable, Sendable { case seen, off, on }

    /// The owner said not to look out for them.
    let off: Bool
    let count: Int
    let items: [Item]

    var isShown: Bool { !off && count > 0 }

    var title: String {
        count == 1 ? "A password is written down in one item" : "A password is written down in \(count) items"
    }
}

/// The reminder that a password manager is the safer place, and the owner's answer to it.
@MainActor
@Observable
final class PasswordNoticeModel {
    let loader: Loader<PasswordNotice>
    private(set) var isSaving = false
    private(set) var didFail = false

    private let api: APIClient
    private nonisolated static let path = "/api/core/password-notice"

    init(session: Session) {
        let api = session.core.api
        self.api = api
        loader = session.loader { try await api.get(Self.path) }
    }

    func answer(_ answer: PasswordNotice.Answer) async {
        guard !isSaving else { return }
        isSaving = true
        didFail = false
        defer { isSaving = false }
        do {
            let now: PasswordNotice = try await api.post(Self.path, body: ["answer": answer])
            loader.set(now)
        } catch {
            didFail = true
        }
    }
}

/// What the app remembers for the notices on My day: that alerts were on here, and which new defaults
/// the owner put off. The demo remembers nothing.
final class DayNoticeMemory {
    private let defaults: UserDefaults?

    init(defaults: UserDefaults?) { self.defaults = defaults }
    @MainActor convenience init(for session: Session) { self.init(defaults: session.isDemo ? nil : .standard) }

    var hadAlerts: Bool {
        get { defaults?.bool(forKey: "hadAlerts") ?? false }
        set { defaults?.set(newValue, forKey: "hadAlerts") }
    }

    /// The newest defaults that were put off, by their number. Newer ones show again.
    var putOffDefaults: Int {
        get { defaults?.integer(forKey: "putOffDefaults") ?? 0 }
        set { defaults?.set(newValue, forKey: "putOffDefaults") }
    }
}

/// The three things My day says beside the day: alerts that stopped here, new defaults that wait for
/// an answer, and a password someone wrote down. One that can't be read is not said.
@MainActor
@Observable
final class DayNoticesModel {
    let access: Loader<AccessRead>
    let passwords: PasswordNoticeModel
    private(set) var haveAlertsStopped = false
    private var putOff: Int

    private let memory: DayNoticeMemory

    init(session: Session, memory: DayNoticeMemory? = nil) {
        let memory = memory ?? DayNoticeMemory(for: session)
        let gate = session.gate
        self.memory = memory
        putOff = memory.putOffDefaults
        access = session.loader { try AccessRead(try await gate.access()) }
        passwords = PasswordNoticeModel(session: session)
    }

    /// New defaults that wait, or what an update stopped until they are answered.
    var review: String? {
        // They can be put off in the setup as well.
        guard max(putOff, memory.putOffDefaults) < AccessDial.latest, let sheet = access.value?.sheet, sheet.asksForAnswer
        else { return nil }
        return AccessLeftovers.stopped(sheet.stopped) ?? "New defaults for \(AccessDefaults.names(sheet)) wait for your answer."
    }

    var password: PasswordNotice? { passwords.loader.value.flatMap { $0.isShown ? $0 : nil } }

    var isAny: Bool { haveAlertsStopped || review != nil || password != nil }

    /// Alerts were on here and the iPhone no longer lets eido show them.
    func look(_ permission: AlertPermission) {
        if permission == .allowed { memory.hadAlerts = true }
        haveAlertsStopped = permission == .off && memory.hadAlerts
    }

    func leaveAlertsOff() {
        memory.hadAlerts = false
        haveAlertsStopped = false
    }

    func putReviewOff() {
        putOff = AccessDial.latest
        memory.putOffDefaults = putOff
    }
}

/// The notices, each with what to do about it and a way to put it away.
struct DayNotices: View {
    let model: DayNoticesModel
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if model.haveAlertsStopped {
                notice(.stopped, "Alerts stopped on this iPhone") {
                    Button("Turn alerts on again") { session.chat.show(ThingRef(.look)) }.buttonStyle(.outline)
                    Button("Leave them off") { model.leaveAlertsOff() }.buttonStyle(.quiet)
                }
            }
            if let review = model.review {
                notice(.waits, review) {
                    Button("Choose") { session.chat.show(ThingRef(.access, ["review": "1"])) }.buttonStyle(.outline)
                    Button("Not now") { model.putReviewOff() }.buttonStyle(.quiet)
                }
            }
            if let password = model.password { written(password) }
        }
    }

    private func notice<Buttons: View>(
        _ mark: SetupMark, _ text: String, detail: String? = nil, @ViewBuilder buttons: () -> Buttons
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            MarkedLine(mark: mark, text: text, detail: detail, isHeadline: false)
            RowOrStack(spacing: 8, stackSpacing: 8) { buttons() }
        }
    }

    private func written(_ password: PasswordNotice) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            MarkedLine(
                mark: .waits, text: password.title, detail: "A password manager is a safer place for it.", isHeadline: false)
            ThingRows {
                ForEach(password.items) { item in
                    ThingRow(title: DocumentText.title(name: item.title, source: item.source), opens: true, action: {
                        session.chat.show(ThingRef(.document, ["id": item.documentId]))
                    }) {
                        Image(systemName: "doc.text").foregroundStyle(Palette.muted)
                    }
                }
            }
            if password.count > password.items.count {
                Text(verbatim: "and \(password.count - password.items.count) more").modifier(Aside())
            }
            RowOrStack(spacing: 8, stackSpacing: 8) {
                Button("Got it") { answer(.seen) }.buttonStyle(.outline)
                Button("Don\u{2019}t remind me") { answer(.off) }.buttonStyle(.quiet)
            }
            .disabled(model.passwords.isSaving)
            if model.passwords.didFail { ProblemNote(text: "That was not saved. Try again.") }
        }
    }

    private func answer(_ answer: PasswordNotice.Answer) {
        Task { await model.passwords.answer(answer) }
    }
}

/// The way back once the reminders about written-down passwords were turned off.
struct PasswordRemindersOff: View {
    let session: Session
    @State private var model: PasswordNoticeModel

    init(session: Session) {
        self.session = session
        _model = State(initialValue: PasswordNoticeModel(session: session))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if model.loader.value?.off == true {
                Text("Reminders about written-down passwords are off.").modifier(Aside())
                Button("Turn on") { Task { await model.answer(.on) } }.buttonStyle(.quiet).disabled(model.isSaving)
                if model.didFail { ProblemNote(text: "That was not saved. Try again.") }
            }
        }
        .reads(model.loader, in: session)
    }
}

extension View {
    /// Reads what the notices on My day need, also when the owner comes back from the iPhone's settings.
    func readsNotices(_ model: DayNoticesModel, in session: Session) -> some View {
        reads(model.access, in: session)
            .reads(model.passwords.loader, in: session)
            .modifier(ReadsAlerts(model: model))
    }
}

private struct ReadsAlerts: ViewModifier {
    let model: DayNoticesModel
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content.task(id: scenePhase) {
            if scenePhase == .active { model.look(await AlertPermission.read()) }
        }
    }
}
