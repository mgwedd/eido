import Foundation
import Observation

/// The copy on this iPhone, for the screens: whether there is one, how old it is, opening and closing
/// it, and what was written while the Mac was away. It works with and without an open session.
@MainActor
@Observable
final class Pocket {
    enum Standing: Equatable {
        /// There is none. `end` says why the last one went, until `endSeen` is called.
        case off(end: PocketEnd?)
        /// The owner asked for one here, and turns it on with a passkey on the Mac.
        case asked
        /// The Mac turned it on. One Face ID takes it into use (`accept`).
        case offered
        /// On, and nothing of it can be opened yet.
        case arriving
        /// It can be opened, unless `door` says why not. `missing` says how much is still to come.
        case on
        /// It is here, and Face ID was set up anew since, so nothing opens it. `ask` gets a new one.
        case lost
    }

    private(set) var record = PocketRecord()
    /// When the copy that is here was made. Nil until its lists have come.
    private(set) var builtAt: Date?
    private(set) var bytes = 0
    /// How many of its files are still to come. It opens without them.
    private(set) var missing = 0
    /// How the collecting that is under way gets on.
    private(set) var progress: PocketProgress?
    /// What the last visit to the Mac came to.
    private(set) var outcome: PocketOutcome?
    /// Present only while the copy is open. A newer copy brings a new one, with no further Face ID.
    private(set) var library: PocketLibrary?
    private(set) var isBusy = false
    /// Signs for `approve`. While its `isSigning` is true, Face ID is over what is being approved, and that
    /// stays in view.
    private(set) var owner: OwnerSigner?
    /// What was written and decided here. It opens by itself, with a Face ID of its own.
    let outbox: PocketOutbox

    /// The demo's own, on made-up data. A session and a copy belong together only when both are, or
    /// neither is.
    @ObservationIgnored let isDemo: Bool
    @ObservationIgnored let store: PocketStore
    @ObservationIgnored private let key: any PocketKey
    @ObservationIgnored private let signer: any DeviceSigner
    @ObservationIgnored private let origin: @MainActor () -> ServerOrigin?
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let sync: PocketSync
    @ObservationIgnored private var opener: (any PocketOpener)?
    /// Goes up when the copy is closed, so that one that was being opened stays closed.
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private var isMeeting = false

    /// `key` opens the copy and `draftKey` the outbox. `signer` is this iPhone's own key.
    init(
        store: PocketStore, key: any PocketKey, draftKey: any PocketKey, signer: any DeviceSigner,
        transport: any HTTPTransport, isDemo: Bool = false, now: @escaping @Sendable () -> Date = { Date() },
        origin: @escaping @MainActor () -> ServerOrigin?
    ) {
        self.isDemo = isDemo
        self.store = store
        self.key = key
        self.signer = signer
        self.now = now
        self.origin = origin
        outbox = PocketOutbox(
            folder: store.folder.appending(path: "outbox", directoryHint: .isDirectory), key: draftKey, now: now)
        let (steps, step) = AsyncStream.makeStream(of: PocketProgress?.self, bufferingPolicy: .bufferingNewest(1))
        sync = PocketSync(store: store, transport: transport, now: now) { _ = step.yield($0) }
        Task { [weak self] in
            for await progress in steps { self?.progress = progress }
        }
    }

    // MARK: - How it stands

    var standing: Standing {
        // Also with a copy here: its ticket is lost, and the grant holds it.
        if record.offer != nil { return .offered }
        guard let copy = record.copy else { return record.isAsked ? .asked : .off(end: record.end) }
        if copy.isLost { return record.isAsked ? .asked : .lost }
        return builtAt == nil ? .arriving : .on
    }

    /// Why the copy does not open now. Nil when it does.
    var door: PocketError? {
        guard let copy = record.copy, builtAt != nil else { return .noCopy }
        return copy.isLost ? .keyLost : copy.problem(at: now())
    }

    /// Reads what is known, at launch and after each step. It asks nobody.
    func load() async {
        outbox.look()
        guard let known = try? await store.record() else { return }
        let index = await known.copy == nil ? nil : store.index()
        let missing = await known.copy == nil ? 0 : store.missing()
        record = known
        builtAt = index.flatMap { ISODate.parse($0.builtAt) }
        bytes = index?.bytes ?? 0
        self.missing = missing
    }

    /// The owner has read why the copy went.
    func endSeen() async {
        try? await store.update { $0.end = nil }
        await load()
    }

    // MARK: - Turning it on

    /// Asks the Mac for a copy, signed with this iPhone's own key after Face ID. It then waits for the
    /// owner's passkey on the Mac. A copy that is here stays until then. Throws `ControlProblem` or
    /// `DeviceKeyError`.
    func ask(_ session: Session) async throws {
        try await busy {
            let known = try await self.store.record()
            if known.goodbye != nil {
                // It was turned off here while the Mac was away. That comes first, or it would end the new one.
                do {
                    try await session.gate.pocketDisable(fingerprint: self.fingerprint(try self.credentialId()))
                } catch {
                    throw ControlProblem(error)
                }
                try await self.store.update { $0.goodbye = nil }
            }
            let point: Data
            if self.key.hasKey(), known.copy?.isLost != true {
                point = try self.key.publicKey()
            } else {
                point = try await self.key.createKey()
                if let copy = known.copy { try await self.store.lose(generation: copy.offer.generation) }
                self.closeLibrary()
            }
            let credentialId = try self.credentialId()
            struct Asked: Encodable, Sendable { let publicKey: String }
            struct Signed: Encodable, Sendable {
                let publicKey: String
                let approval: ControlSignature
            }
            let publicKey = Base64URL.encode(point)
            let control = ControlApproval(session)
            let checked = try await control.prepare(
                "/api/gate/pocket/request/prepare", body: Asked(publicKey: publicKey),
                expected: ExpectedControl(
                    target: "pocket:\(credentialId)",
                    payload: [
                        "action": "pocket.request", "credentialId": .string(credentialId),
                        "publicKeySha256": .string(PocketFormat.sha256(point)),
                    ]))
            let mine: PocketMine
            do {
                mine = try await control.submit(
                    checked, to: "/api/gate/pocket/request", reason: "Ask your Mac for a copy on this iPhone",
                    body: { Signed(publicKey: publicKey, approval: $0) })
            } catch ControlProblem.unconfirmed {
                // It may have arrived all the same, and the Mac knows.
                guard let found = try? await session.gate.pocketMine(),
                      found.state == .waiting || found.askedAgainAt != nil
                else { throw ControlProblem.unconfirmed }
                mine = found
            }
            try await self.take(mine, credentialId: credentialId, gate: session.gate)
        }
    }

    /// Everything there is to do once the Mac is there: hear how the copy stands, collect what is new,
    /// and send what waits in an open outbox. Called when a session opens, and when the app comes back.
    func meet(_ session: Session) async {
        guard session.isDemo == isDemo, !isMeeting, let credentialId = try? credentialId() else { return }
        isMeeting = true
        defer { isMeeting = false }
        // No answer, or one to a session that is over, says nothing about the copy.
        if let mine = try? await session.gate.pocketMine() {
            try? await take(mine, credentialId: credentialId, gate: session.gate)
        }
        await collect()
        await sendOutbox(session)
    }

    /// What the gate says about this iPhone's copy, against what is here. Only this and the end of its
    /// ticket (`collect`) erase a copy, and only the one they are about.
    private func take(_ mine: PocketMine, credentialId: String, gate: GateClient) async throws {
        let known = try await store.record()
        // One from before this iPhone was set up again is another device's to the gate. It ends with its ticket.
        let here = known.copy.flatMap { $0.offer.credentialId == credentialId ? $0.offer.generation : nil }
        switch mine.state {
        case .off:
            if let here { try await erase(here) }
            try await store.update { record in
                record.isAsked = false
                record.offer = nil
                record.goodbye = nil
            }
        case .waiting:
            try await store.update { record in
                record.isAsked = true
                record.offer = nil
            }
        case .on:
            guard let offer = mine.offer(for: credentialId) else { throw PocketError.unreadable }
            let isAsked = mine.askedAgainAt != nil
            if known.goodbye == offer.generation {
                // It was turned off here while the Mac was away.
                try await gate.pocketDisable(fingerprint: fingerprint(credentialId))
                try await store.update { $0.goodbye = nil }
            } else if here == offer.generation, await store.ticket() != nil {
                try await store.reached(generation: offer.generation, at: now())
                try await store.update { $0.isAsked = isAsked }
            } else {
                if let here, here != offer.generation { try await erase(here) }
                try await store.update { record in
                    record.offer = offer
                    record.isAsked = isAsked
                    record.goodbye = nil
                }
            }
        }
        await load()
    }

    private func erase(_ generation: Int) async throws {
        closeLibrary()
        try await store.erase(because: .turnedOffOnMac, generation: generation)
    }

    /// Opens what the Mac sealed to this iPhone, after Face ID, and starts to collect. Throws
    /// `PocketError.keyLost` when it was sealed to an earlier key: then only `ask` helps.
    func accept() async throws {
        try await busy {
            guard let offer = try await self.store.record().offer else { throw PocketError.noCopy }
            let opener = try await self.key.unlock(reason: "Turn on the copy on this iPhone")
            defer { opener.close() }
            let grant: PocketGrant
            do {
                grant = try PocketGrant.open(
                    offer.sealed, credentialId: offer.credentialId, generation: offer.generation, with: opener)
            } catch PocketError.notOurs {
                throw PocketError.keyLost
            }
            self.closeLibrary()
            try await self.store.adopt(offer, ticket: grant.ticket, at: self.now())
        }
        await collect()
    }

    // MARK: - Collecting

    /// Fetches what is new. It opens nothing and needs no session, so it also runs in the background.
    @discardableResult
    func collect() async -> PocketOutcome {
        guard let origin = origin() else { return .off }
        let came = await sync.collect(from: origin) { [weak self] in await self?.renew() }
        outcome = came
        if came == .turnedOff { closeLibrary() }
        await load()
        return came
    }

    /// A newer copy takes the place of the open one at once, with the Face ID that opened it: what the
    /// owner's rules closed since is gone from it.
    private func renew() async {
        await load()
        guard let earlier = library, let opener else { return }
        let started = turn
        let newer = try? await PocketLibrary.open(from: store, with: opener, at: now())
        guard started == turn, library === earlier else {
            await newer?.close()
            return
        }
        library = newer
        await earlier.close()
    }

    // MARK: - Opening

    /// One Face ID, and the copy is open. Throws `PocketError` for a copy that is too old or not there,
    /// and then asks for no Face ID; `DeviceKeyError` when Face ID did not go through.
    func open() async throws {
        guard library == nil else { return }
        try await busy {
            let copy = try await self.store.door(at: self.now()).copy
            let started = self.turn
            do {
                let opener = try await self.key.unlock(reason: "Open the copy on this iPhone")
                do {
                    let library = try await PocketLibrary.open(from: self.store, with: opener, at: self.now())
                    guard started == self.turn else {
                        await library.close()
                        throw PocketError.closed
                    }
                    self.opener = opener
                    self.library = library
                } catch {
                    opener.close()
                    throw error
                }
            } catch {
                // Nothing goes with its key: only the Mac ends a copy. But a new one has to be asked for.
                if error as? DeviceKeyError == .keyMissing || error as? PocketError == .keyLost {
                    try? await self.store.lose(generation: copy.offer.generation)
                    await self.load()
                }
                throw error
            }
            await self.load()
        }
    }

    /// Drops everything that Face ID opened: when the app locks, when it leaves the screen, and when the
    /// owner closes the copy.
    func close() {
        closeLibrary()
        outbox.close()
    }

    /// The Mac is back and a session is open, so the copy is put away. The outbox stays open for what it
    /// has to say: the session shows the same things.
    func putAway() { closeLibrary() }

    /// Face ID is on screen for something of the copy, which stays in view behind it.
    var isAskingFace: Bool { isBusy || outbox.isOpening || owner?.isSigning == true }

    private func closeLibrary() {
        turn += 1
        opener?.close()
        opener = nil
        guard let open = library else { return }
        library = nil
        Task { await open.close() }
    }

    /// iOS asks for memory.
    func trim() async { await library?.trim() }

    // MARK: - Away from the Mac

    /// Keeps an answer to something in the copy, with what the copy knows of its conversation.
    @discardableResult
    func reply(to row: PocketRow, _ body: String) async throws -> PocketEntry.ID {
        guard let library else { throw PocketError.closed }
        let newest = try await library.newest(inThreadOf: row)
        return try await outbox.add(.reply(PocketDraft.Reply(to: row, newest: newest, body: body)))
    }

    /// Face ID over something that waited when the copy was made, exactly as it was shown. The yes stays in
    /// the outbox until the Mac is back. `original` is the email that a forward passes on.
    func approve(_ waiting: PocketWaiting, original: PocketItem? = nil) async throws {
        guard let origin = origin() else { throw DeviceKeyError.keyMissing }
        let owner = owner ?? OwnerSigner(signer: signer, origin: origin)
        self.owner = owner
        try await outbox.approve(waiting, original: original, signer: owner)
    }

    /// Sends what waits in the outbox, if it is open and a session is. Nil when nothing was tried.
    @discardableResult
    func sendOutbox(_ session: Session) async -> PocketOutbox.Sending? {
        guard session.isDemo == isDemo, let credentialId = try? credentialId() else { return nil }
        // An empty one needs no Face ID, and the gate's newest row is kept all the same.
        if outbox.count == 0 { try? await outbox.open() }
        guard outbox.isOpen, !outbox.isSending else { return nil }
        let head = try? await store.record().head
        let sending = await outbox.send(to: session.gate.api, as: credentialId, seen: head) { head in
            try await store.update { $0.head = head }
        }
        if sending == .sessionEnded { _ = await session.refused() }
        await load()
        return sending
    }

    // MARK: - Turning it off

    /// Erases the copy here at once, and tells the Mac: now when `session` is open, or the next time they
    /// meet. What was written here stays.
    func turnOff(_ session: Session?) async throws {
        let known = try await store.record()
        guard let offer = known.copy?.offer ?? known.offer else {
            // Only asked for so far, and that stands on the Mac alone.
            guard known.isAsked else { return }
            guard let session, session.isDemo == isDemo else { throw APIError.unreachable }
            try await session.gate.pocketDisable(fingerprint: fingerprint(try credentialId()))
            try await store.update { $0.isAsked = false }
            await load()
            return
        }
        closeLibrary()
        try await store.erase(because: .turnedOffHere)
        try await store.update { record in
            record.goodbye = offer.generation
            record.offer = nil
            record.isAsked = false
            record.end = .turnedOffHere
        }
        await load()
        // When the Mac does not hear it now, `goodbye` has it told at the next meeting.
        guard let session, session.isDemo == isDemo,
              (try? await session.gate.pocketDisable(fingerprint: fingerprint(offer.credentialId))) != nil
        else { return }
        try await store.update { $0.goodbye = nil }
        await load()
    }

    /// This iPhone is no longer one of eido's. When the owner took it off here, the copy goes with it. When
    /// eido says so, the copy's own ticket has the last word. The outbox stays: nothing in it is the Mac's.
    func forget(because loss: EnrolmentLoss?) async {
        close()
        owner = nil
        if loss == nil {
            try? await store.erase(because: .removed)
            try? await store.update { record in
                record.offer = nil
                record.isAsked = false
                record.head = nil
            }
            await load()
        } else {
            await collect()
        }
    }

    // MARK: - Parts

    private func credentialId() throws -> String {
        guard let spki = WireFormat.spki(x963PublicKey: try signer.publicKey()) else { throw DeviceKeyError.keyMissing }
        return WireFormat.credentialId(spki: spki)
    }

    /// How the gate names a device in its lists: SHA-256 of its credential id.
    private func fingerprint(_ credentialId: String) -> String { PocketFormat.sha256(Data(credentialId.utf8)) }

    /// One step at a time: a second tap does nothing while one is under way.
    private func busy(_ step: @MainActor () async throws -> Void) async throws {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        try await step()
    }
}
