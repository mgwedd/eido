import Foundation

/// What a visit to the Mac for the copy came to.
enum PocketOutcome: Equatable, Sendable {
    /// No copy is on, so nothing was asked.
    case off
    /// Everything of the newest copy is here. `isNew` when something of it was not before.
    case whole(isNew: Bool)
    /// The Mac turned this copy off, so it was erased here.
    case turnedOff
    /// The Mac has not finished the first one.
    case busy
    case offline
    /// The Mac does not know this copy's ticket, or this iPhone can't read it. Nothing was erased.
    case unknownTicket
    /// The Mac offers an older copy than the one here, so nothing was taken.
    case older
    case noRoom
    /// It was cut short. What came stays, and the next visit goes on from there.
    case stopped
    case failed
}

struct PocketProgress: Equatable, Sendable {
    var arrived: Int
    let total: Int
}

/// Collects sealed files. It opens nothing, so it also runs while the iPhone is locked.
actor PocketSync {
    /// How many files are fetched at once.
    private static let lanes = 4

    private let store: PocketStore
    private let transport: any HTTPTransport
    private let now: @Sendable () -> Date
    private var running: Task<PocketOutcome, Never>?
    private var progress: PocketProgress?
    private let report: @Sendable (PocketProgress?) -> Void

    init(
        store: PocketStore, transport: any HTTPTransport, now: @escaping @Sendable () -> Date = { Date() },
        report: @escaping @Sendable (PocketProgress?) -> Void = { _ in }
    ) {
        self.store = store
        self.transport = transport
        self.now = now
        self.report = report
    }

    /// Brings the copy up to date. A second call while one runs waits for that one. `renewed` runs once the
    /// newer copy opens in place of the one before, with some of its parts perhaps still to come.
    func collect(
        from origin: ServerOrigin, renewed: @escaping @Sendable () async -> Void = {}
    ) async -> PocketOutcome {
        if let running { return await running.value }
        let client = PocketClient(origin: origin, transport: transport)
        let visit = Task { await self.visit(client, renewed) }
        running = visit
        let outcome = await withTaskCancellationHandler { await visit.value } onCancel: { visit.cancel() }
        running = nil
        progress = nil
        report(nil)
        return outcome
    }

    private func visit(_ client: PocketClient, _ renewed: @Sendable () async -> Void) async -> PocketOutcome {
        guard let copy = try? await store.record().copy else { return .off }
        guard let ticket = await store.ticket() else { return .unknownTicket }
        let generation = copy.offer.generation
        var isNew = false
        do {
            // A newer copy can take the place of the one being fetched, so its files are gone.
            for _ in 0..<3 {
                let index = try await client.index(ticket: ticket)
                guard index.credentialId == copy.offer.credentialId, index.generation == generation else { return .failed }
                guard try await index.seq >= store.record().copy?.seq ?? 0 else { return .older }
                try await store.reached(generation: generation, at: now())
                let before = await store.index()
                let missing = try await store.begin(index)
                isNew = isNew || !missing.isEmpty || before != index
                let lists = missing.filter { index.lists.contains($0) }
                var isWhole = true
                tell(PocketProgress(arrived: index.bytes - missing.reduce(0) { $0 + $1.bytes }, total: index.bytes))
                do {
                    isWhole = try await fetch(lists, generation: generation, ticket: ticket, client: client)
                    if isWhole, before != index { await renewed() }
                    let parts = missing.filter { !lists.contains($0) }
                    let came = try await fetch(parts, generation: generation, ticket: ticket, client: client)
                    isWhole = isWhole && came
                } catch PocketClient.Problem.gone {
                    continue
                }
                return isWhole ? .whole(isNew: isNew) : .failed
            }
            return .busy
        } catch PocketClient.Problem.turnedOff {
            // Only the copy that was asked about: the owner may have turned on another meanwhile.
            try? await store.erase(because: .turnedOffOnMac, generation: generation)
            return .turnedOff
        } catch {
            return Self.outcome(error)
        }
    }

    private static func outcome(_ error: any Error) -> PocketOutcome {
        switch error {
        case is CancellationError: .stopped
        // It was turned off here meanwhile.
        case PocketError.noCopy: .off
        case PocketClient.Problem.busy: .busy
        case PocketClient.Problem.offline: .offline
        case PocketClient.Problem.unknownTicket: .unknownTicket
        case let error as CocoaError where error.code == .fileWriteOutOfSpace: .noRoom
        default: .failed
        }
    }

    /// False when a file that came is not the one that was named. The others still arrive, and the next
    /// visit asks for that one again.
    private func fetch(
        _ files: [PocketBlob], generation: Int, ticket: Data, client: PocketClient
    ) async throws -> Bool {
        try await withThrowingTaskGroup(of: Bool.self) { group in
            var waiting = files.makeIterator()
            for _ in 0..<Self.lanes {
                guard let file = waiting.next() else { break }
                group.addTask { try await self.came(file, generation: generation, ticket: ticket, client: client) }
            }
            var isSound = true
            while let came = try await group.next() {
                isSound = isSound && came
                guard let file = waiting.next() else { continue }
                group.addTask { try await self.came(file, generation: generation, ticket: ticket, client: client) }
            }
            return isSound
        }
    }

    private func came(_ file: PocketBlob, generation: Int, ticket: Data, client: PocketClient) async throws -> Bool {
        do {
            try await fetch(file, generation: generation, ticket: ticket, client: client)
            return true
        } catch PocketError.damaged {
            return false
        }
    }

    /// One file, piece by piece, going on from what came of it before.
    private func fetch(_ file: PocketBlob, generation: Int, ticket: Data, client: PocketClient) async throws {
        var offset = await store.arrived(file)
        var counted = offset
        advance(by: offset)
        while true {
            try Task.checkCancellation()
            let piece = try await client.piece(of: file, from: offset, ticket: ticket)
            let isWhole = try await store.add(piece.data, to: file, at: piece.offset, generation: generation)
            offset = piece.offset + piece.data.count
            advance(by: offset - counted)
            counted = offset
            if isWhole { return }
        }
    }

    private func advance(by bytes: Int) {
        guard var progress, bytes != 0 else { return }
        progress.arrived += bytes
        tell(progress)
    }

    private func tell(_ next: PocketProgress) {
        progress = next
        report(next)
    }
}
