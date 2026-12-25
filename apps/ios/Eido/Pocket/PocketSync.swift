import Foundation

/// What a visit to the Mac for the copy came to.
enum PocketOutcome: Equatable, Sendable {
    /// No copy is on, so nothing was asked.
    case off
    /// The copy here is the newest one. `isNew` when it was not before.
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
///
/// The copy here stays whole and stays the one that opens until every file of the next one has come.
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

    /// Brings the copy up to date. A second call while one runs waits for that one.
    func collect(from origin: ServerOrigin) async -> PocketOutcome {
        if let running { return await running.value }
        let client = PocketClient(origin: origin, transport: transport)
        let visit = Task { await self.visit(client) }
        running = visit
        let outcome = await withTaskCancellationHandler { await visit.value } onCancel: { visit.cancel() }
        running = nil
        progress = nil
        report(nil)
        return outcome
    }

    private func visit(_ client: PocketClient) async -> PocketOutcome {
        guard let copy = try? await store.record().copy else { return .off }
        guard let ticket = await store.ticket() else { return .unknownTicket }
        let generation = copy.offer.generation
        do {
            // A newer copy can take the place of the one being fetched, so its files are gone.
            for _ in 0..<3 {
                let index = try await client.index(ticket: ticket)
                guard index.credentialId == copy.offer.credentialId, index.generation == generation else { return .failed }
                guard index.seq >= copy.seq else { return .older }
                try await store.reached(generation: generation, at: now())
                guard let missing = try await store.begin(index) else { return .whole(isNew: false) }
                do {
                    try await fetch(missing, of: index, ticket: ticket, client: client)
                } catch PocketClient.Problem.gone {
                    continue
                }
                try await store.finish(index)
                return .whole(isNew: true)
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
        case PocketClient.Problem.busy: .busy
        case PocketClient.Problem.offline: .offline
        case PocketClient.Problem.unknownTicket: .unknownTicket
        case let error as CocoaError where error.code == .fileWriteOutOfSpace: .noRoom
        default: .failed
        }
    }

    private func fetch(
        _ files: [PocketBlob], of index: PocketIndex, ticket: Data, client: PocketClient
    ) async throws {
        let left = files.reduce(0) { $0 + $1.bytes }
        tell(PocketProgress(arrived: index.bytes - left, total: index.bytes))
        let generation = index.generation
        try await withThrowingTaskGroup(of: Void.self) { group in
            var waiting = files.makeIterator()
            for _ in 0..<Self.lanes {
                guard let file = waiting.next() else { break }
                group.addTask { try await self.fetch(file, generation: generation, ticket: ticket, client: client) }
            }
            while try await group.next() != nil {
                guard let file = waiting.next() else { continue }
                group.addTask { try await self.fetch(file, generation: generation, ticket: ticket, client: client) }
            }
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
