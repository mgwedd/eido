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
        /// On, and its first files are still on their way.
        case arriving
        /// It can be opened, unless `door` says why not.
        case on
    }

    private(set) var record = PocketRecord()
    /// When the copy that is here was made. Nil until the first one is whole.
    private(set) var builtAt: Date?
    private(set) var bytes = 0
    private(set) var progress: PocketProgress?
    /// What the last visit to the Mac came to.
    private(set) var outcome: PocketOutcome?
    /// Present only while the copy is open.
    private(set) var library: PocketLibrary?
    /// Present only while it is open. It opens with the copy, or by itself.
    private(set) var outbox: PocketOutbox?
    /// How many entries there are, also while it is closed or can't be opened any more (`isOutboxLost`).
    private(set) var outboxCount = 0
    /// The outbox was sealed for a Face ID that is no longer set up. Only `clearLostOutbox` helps.
    private(set) var isOutboxLost = false
    private(set) var isBusy = false

    @ObservationIgnored let store: PocketStore
    @ObservationIgnored private let key: any PocketKey
    @ObservationIgnored private let signer: any DeviceSigner
    @ObservationIgnored private let origin: @MainActor () -> ServerOrigin?
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let sync: PocketSync
    @ObservationIgnored private var opener: (any PocketOpener)?
    /// Goes up when the copy is closed, so that one that was being opened stays closed.
    @ObservationIgnored private var turn = 0

    init(
        store: PocketStore, key: any PocketKey, signer: any DeviceSigner, transport: any HTTPTransport,
        now: @escaping @Sendable () -> Date = { Date() }, origin: @escaping @MainActor () -> ServerOrigin?
    ) {
        self.store = store
        self.key = key
        self.signer = signer
        self.now = now
        self.origin = origin
        let (steps, step) = AsyncStream.makeStream(of: PocketProgress?.self, bufferingPolicy: .bufferingNewest(1))
        sync = PocketSync(store: store, transport: transport, now: now) { _ = step.yield($0) }
        Task { [weak self] in
            for await progress in steps { self?.progress = progress }
        }
    }

    private var outboxFolder: URL { store.folder.appending(path: "outbox", directoryHint: .isDirectory) }

    // MARK: - How it stands

    var standing: Standing {
        // Also with a copy here: its ticket is lost, and the grant holds it.
        if record.offer != nil { return .offered }
        if record.copy != nil { return builtAt == nil ? .arriving : .on }
        return record.isAsked ? .asked : .off(end: record.end)
    }

    /// Why the copy does not open now. Nil when it does.
    var door: PocketError? {
        guard let copy = record.copy, builtAt != nil else { return .noCopy }
        return copy.problem(at: now())
    }

    /// Reads what is known, at launch and after each step. It asks nobody.
    func load() async {
        guard let known = try? await store.record() else { return }
        let index = await store.index()
        record = known
        builtAt = known.copy == nil ? nil : index.flatMap { ISODate.parse($0.builtAt) }
        bytes = known.copy == nil ? 0 : index?.bytes ?? 0
        outboxCount = PocketOutbox.count(in: outboxFolder)
        if outboxCount > 0, !key.hasKey() { isOutboxLost = true }
    }

    /// The owner has read why the copy went.
    func endSeen() async {
        try? await store.update { $0.end = nil }
        await load()
    }

    // MARK: - Turning it on

    /// Asks the Mac for a copy, signed with this iPhone's own key after Face ID. It then waits for the
    /// owner's passkey on the Mac. Throws `ControlProblem` or `DeviceKeyError`.
    func ask(_ session: Session) async throws {
        try await busy {
            // An outbox may be sealed to the key there is, so a new one is made only when there is none.
            let point = try await self.key.hasKey() ? self.key.publicKey() : self.key.createKey()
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
                let found = try? await session.gate.pocketMine()
                guard let found, found.state != .off else { throw ControlProblem.unconfirmed }
                mine = found
            }
            try await self.take(mine, credentialId: credentialId)
        }
    }

    /// Everything there is to do once the Mac is there: hear how the copy stands, collect what is new,
    /// and send what waits in an open outbox. Called when a session opens, and when the app comes back.
    func meet(_ session: Session) async {
        guard !session.isDemo, let credentialId = try? credentialId() else { return }
        if let mine = try? await session.gate.pocketMine() {
            try? await take(mine, credentialId: credentialId, gate: session.gate)
        }
        await collect()
        await sendOutbox(session)
    }

    /// What the gate says about this iPhone's copy, against what is here.
    private func take(_ mine: PocketMine, credentialId: String, gate: GateClient? = nil) async throws {
        var known = try await store.record()
        if let copy = known.copy, copy.offer.credentialId != credentialId {
            // This iPhone was set up again, so the copy belongs to a key that is gone.
            try await store.erase(because: .removed)
            known = try await store.record()
        }
        let here = known.copy?.offer.generation
        switch mine.state {
        case .off:
            // Without a generation it says nothing about the copy that is here: its ticket will.
            if let here, mine.generation == here { try await store.erase(because: .turnedOffOnMac, generation: here) }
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
            if known.goodbye == offer.generation {
                // It was turned off here while the Mac was away.
                guard let gate else { return }
                try await gate.pocketDisable(fingerprint: fingerprint(credentialId))
                try await store.update { $0.goodbye = nil }
            } else if here == offer.generation, await store.ticket() != nil {
                try await store.reached(generation: offer.generation, at: now())
                try await store.update { $0.copy?.offer.maxAgeDays = offer.maxAgeDays }
            } else {
                // Another generation: the one that is here was turned off before this one was turned on.
                if let here, here != offer.generation { try await store.erase(because: .turnedOffOnMac, generation: here) }
                try await store.update { record in
                    record.offer = offer
                    record.isAsked = false
                    record.goodbye = nil
                }
            }
        }
        await load()
    }

    /// Opens what the Mac sealed to this iPhone, after Face ID, and starts to collect.
    func accept() async throws {
        try await busy {
            guard let offer = try await self.store.record().offer else { throw PocketError.noCopy }
            let opener = try await self.unlock("Turn on the copy on this iPhone")
            defer { opener.close() }
            let grant = try PocketGrant.open(
                offer.sealed, credentialId: offer.credentialId, generation: offer.generation, with: opener)
            try await self.store.adopt(offer, ticket: grant.ticket, at: self.now())
        }
        await collect()
    }

    // MARK: - Collecting

    /// Fetches what is new. It opens nothing and needs no session, so it also runs in the background.
    @discardableResult
    func collect() async -> PocketOutcome {
        guard let origin = origin() else { return .off }
        let came = await sync.collect(from: origin)
        outcome = came
        if came == .turnedOff { await closeLibrary() }
        await load()
        return came
    }

    // MARK: - Opening

    /// One Face ID, and the copy and the outbox are open. Throws `PocketError` for a copy that is too old
    /// or not there, and then asks for no Face ID; `DeviceKeyError` when Face ID did not go through.
    func open() async throws {
        guard library == nil else { return }
        try await busy {
            _ = try await self.store.door(at: self.now())
            let started = self.turn
            let opener = try await self.unlock("Open the copy on this iPhone")
            do {
                let library = try await PocketLibrary.open(from: self.store, with: opener, at: self.now())
                guard started == self.turn else {
                    await library.close()
                    throw PocketError.closed
                }
                self.library = library
            } catch {
                opener.close()
                throw error
            }
            self.opener?.close()
            self.opener = opener
            self.openOutbox(with: opener)
        }
    }

    /// Opens only what was written here: to send it, or when the copy itself is off or too old.
    func openOutbox() async throws {
        guard outbox == nil, !isOutboxLost else { return }
        try await busy {
            let started = self.turn
            let opener = try await self.unlock("Open what you wrote on this iPhone")
            guard started == self.turn else {
                opener.close()
                throw PocketError.closed
            }
            self.opener?.close()
            self.opener = opener
            self.openOutbox(with: opener)
        }
    }

    private func openOutbox(with opener: any PocketOpener) {
        guard outbox == nil, let point = try? key.publicKey() else { return }
        do {
            outbox = try PocketOutbox(folder: outboxFolder, point: point, opener: opener, now: now)
            isOutboxLost = false
        } catch PocketError.notOurs {
            isOutboxLost = true
        } catch {
            // The files could not be read just now. They are still there for the next time.
        }
        outboxCount = PocketOutbox.count(in: outboxFolder)
    }

    /// Drops an outbox that nothing opens any more, once the owner has read that it is lost.
    func clearLostOutbox() {
        guard isOutboxLost else { return }
        try? FileManager.default.removeItem(at: outboxFolder)
        isOutboxLost = false
        outboxCount = 0
        if let opener { openOutbox(with: opener) }
    }

    /// Drops everything that Face ID opened: when the app locks, when it leaves the screen, and when the
    /// owner closes the copy.
    func close() async {
        turn += 1
        outbox?.close()
        outbox = nil
        opener?.close()
        opener = nil
        await closeLibrary()
        outboxCount = PocketOutbox.count(in: outboxFolder)
    }

    private func closeLibrary() async {
        let open = library
        library = nil
        await open?.close()
    }

    /// iOS asks for memory.
    func trim() async { await library?.trim() }

    /// Sends what waits in the outbox, if it is open and a session is.
    @discardableResult
    func sendOutbox(_ session: Session) async -> PocketOutbox.Sending? {
        guard !session.isDemo, let outbox else { return nil }
        let sending = await outbox.send(gate: session.gate, core: session.core, generation: record.copy?.offer.generation)
        if sending == .sessionEnded { _ = await session.refused() }
        outboxCount = PocketOutbox.count(in: outboxFolder)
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
            guard let session else { throw APIError.unreachable }
            try await session.gate.pocketDisable(fingerprint: fingerprint(try credentialId()))
            try await store.update { $0.isAsked = false }
            await load()
            return
        }
        await closeLibrary()
        try await store.erase(because: .turnedOffHere)
        try await store.update { record in
            record.goodbye = offer.generation
            record.end = .turnedOffHere
        }
        await load()
        guard let session, !session.isDemo else { return }
        try await session.gate.pocketDisable(fingerprint: fingerprint(offer.credentialId))
        try await store.update { $0.goodbye = nil }
        await load()
    }

    /// This iPhone is no longer one of eido's. The copy goes. What was written here goes too when the
    /// owner took it off, and stays when the Mac did, for as long as its key does.
    func forget(because loss: EnrolmentLoss?) async {
        await close()
        switch loss {
        case nil:
            key.deleteKey()
            await store.eraseAll()
        case .revoked: try? await store.erase(because: .removed)
        case .keyLost:
            // Face ID was set up anew, which ended this key with the other.
            key.deleteKey()
            try? await store.erase(because: .faceChanged)
        }
        await load()
    }

    // MARK: - Parts

    private func unlock(_ reason: String) async throws -> any PocketOpener {
        do {
            return try await key.unlock(reason: reason)
        } catch DeviceKeyError.keyMissing {
            // Nothing opens the copy any more, so it goes. A new one starts with `ask`.
            key.deleteKey()
            try? await store.erase(because: .faceChanged)
            await load()
            throw DeviceKeyError.keyMissing
        }
    }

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
