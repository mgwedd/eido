import Foundation
import Observation

/// A thing of the copy to go back to: where it lies, and what eido calls it, in case a newer copy has
/// it in another place.
struct AwayThing: Hashable, Sendable {
    let id: PocketRow.ID
    let area: PocketArea
    let source: String
    let ref: String

    init(_ row: PocketRow) {
        id = row.id
        area = row.area
        source = row.source
        ref = row.ref
    }
}

/// A page of the copy, over its first one. It names what it shows and holds nothing of it.
enum AwayPlace: Hashable, Sendable {
    case area(PocketArea)
    case thing(AwayThing)
    /// What waited for a yes, and one of them.
    case waiting
    case decide(String)
    case outbox
}

/// The copy on this iPhone as a place to be. It opens over whatever the app shows, which stays under it
/// as it was, and it goes by itself once the Mac is back and the owner is not in the middle of something.
@MainActor
@Observable
final class AwayModel {
    enum Reason: Equatable, Sendable {
        /// The Mac did not answer, so the copy stands in for it.
        case macIsAway
        /// The owner opened it, and the Mac may well be there.
        case asked
    }

    enum Mac: Equatable, Sendable {
        case away
        /// It answers, and this iPhone has to sign in first.
        case locked
        /// It answers, and a session is open.
        case open
    }

    /// Why the copy is on screen. Nil while it is not.
    private(set) var reason: Reason?
    private(set) var mac = Mac.away
    var path: [AwayPlace] = []
    /// What is being written. It stays through a look at another app, as a question in the chat does.
    var writing: AwayWriting?
    /// What is typed into the search of the first page.
    var search = ""
    /// Why the last try to open it did not work.
    private(set) var trouble: String?

    @ObservationIgnored private let model: AppModel
    @ObservationIgnored private let own: Pocket

    init(model: AppModel, pocket: Pocket) {
        self.model = model
        own = pocket
    }

    var isOpen: Bool { reason != nil }

    /// The demo has a copy of its own.
    var pocket: Pocket { model.demo?.pocket ?? own }
    var isDemo: Bool { model.demo != nil }

    /// The owner reads, searches or writes something, so the copy stays until they are done.
    var isInUse: Bool { !path.isEmpty || writing != nil || !search.trimmingCharacters(in: .whitespaces).isEmpty }

    /// There is a copy that one Face ID opens.
    var canStandIn: Bool { pocket.standing != .lost && pocket.door == nil }

    /// What waits can go out now, and what became of things can be looked at on the Mac.
    var isMacThere: Bool {
        guard let session = model.session, !session.awaitsGate else { return false }
        return reason == nil || mac == .open
    }

    // MARK: - Opening and closing

    /// Opens the copy with one Face ID. In place of a Mac that is away it comes on screen once it is open;
    /// asked for by the owner it is there at once, and says why when it does not open.
    func open(_ reason: Reason, at place: AwayPlace? = nil, search words: String? = nil) async {
        trouble = nil
        if self.reason == nil {
            if reason == .asked { self.reason = .asked }
            mac = reason == .asked && model.session != nil ? .open : .away
        }
        if let place { path = [place] }
        if let words {
            path = []
            search = words
        }
        // Asked for as the app starts, before it has looked.
        if pocket.record == PocketRecord() { await pocket.load() }
        await unlock()
        if pocket.library != nil, self.reason == nil {
            // The demo's Mac is there until now.
            if reason == .macIsAway { model.demo?.server.goAway(true) }
            self.reason = reason
        }
    }

    /// Face ID for a copy that has closed, as after a look at another app.
    func unlock() async {
        trouble = nil
        do {
            try await pocket.open()
        } catch {
            trouble = PocketWords.trouble(error)
        }
    }

    /// Back to what is under it. Nothing that was written is lost: it is in the outbox.
    func close() {
        guard let was = reason else { return }
        reason = nil
        path = []
        writing = nil
        search = ""
        trouble = nil
        model.demo?.server.goAway(false)
        // An open session shows what became of things. Everything else locks with the app.
        if model.session != nil, model.session?.awaitsGate != true { pocket.putAway() } else { pocket.close() }
        mac = .away
        // The cards of the session read again: they are from before the Mac went.
        if was == .macIsAway { model.session?.changed() }
    }

    /// Shows something that waits on the Mac, in the session that is open.
    func review(_ intent: String) {
        guard isMacThere, let session = model.session else { return }
        close()
        session.chat.show(ThingRef(.waiting, ["intent": intent]))
    }

    // MARK: - The Mac

    /// Looks for the Mac for as long as the copy stands in for it.
    func follow(every pause: Duration = .seconds(5)) async {
        while !Task.isCancelled, reason == .macIsAway {
            await look()
            goBackIfFree()
            try? await Task.sleep(for: pause)
        }
    }

    /// Asks once whether the Mac is there. When it has come back, what is new is collected and what waits
    /// in an open outbox goes out, while the owner goes on reading.
    func look() async {
        let found = await standing()
        guard isOpen else { return }
        if model.phase == .enrolment {
            // This iPhone was taken off eido, and the copy goes with it.
            close()
            return
        }
        let isBack = mac == .away && found != .away
        mac = found
        guard isBack || (found == .open && pocket.outbox.isOpen && pocket.outbox.pending > 0) else { return }
        await send()
    }

    private func standing() async -> Mac {
        if model.demo != nil { return model.demo?.server.isReachable == true ? .open : .away }
        guard let gate = model.gateClient(), (try? await gate.status()) != nil else { return .away }
        await model.refreshSession()
        guard let session = model.session else { return .locked }
        return session.awaitsGate ? .away : .open
    }

    /// Sends what waits, where the Mac is there and the outbox is open, and collects what is new.
    func send() async {
        if isMacThere, let session = model.session { await pocket.meet(session) } else { await pocket.collect() }
    }

    /// The app is as it was once the Mac is back, unless the owner is in the middle of something here.
    func goBackIfFree() {
        // A copy that has closed shows nothing to be in the middle of, but for what was being written.
        guard reason == .macIsAway, mac == .open, !isInUse || (pocket.library == nil && writing == nil) else { return }
        close()
    }

    /// The Mac is back and wants a new sign-in, which takes a Face ID of its own.
    func signIn() async {
        await model.unlock()
        guard model.session != nil else {
            trouble = UnlockView.message(model.lockNotice)
            return
        }
        mac = .open
        await send()
        goBackIfFree()
    }

    /// Only in the demo: its Mac is there again.
    func bringBack() async {
        model.demo?.server.goAway(false)
        await look()
        goBackIfFree()
    }
}
