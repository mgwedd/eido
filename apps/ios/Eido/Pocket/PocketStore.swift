import Foundation
import Security

/// Why this iPhone has no copy any more.
enum PocketEnd: String, Codable, Sendable {
    case turnedOffOnMac
    case turnedOffHere
    /// This iPhone is no longer one of eido's.
    case removed
}

/// A copy the Mac turned on, sealed to this iPhone (`GatePocketMine` with state `on`).
struct PocketOffer: Codable, Equatable, Sendable {
    let credentialId: String
    let generation: Int
    var maxAgeDays: Int
    /// The `PocketGrant`, sealed to the copy key.
    let sealed: Data
}

/// A row of the gate's log (`GateAuditHead`). Its hash covers every row before it, so a gate that no
/// longer has it runs from an older copy of its database.
struct PocketHead: Codable, Equatable, Sendable {
    let seq: Int
    let rowHash: String
}

/// What this iPhone knows of its copy between launches. Nothing in it is secret: the grant is sealed.
struct PocketRecord: Codable, Equatable, Sendable {
    /// How far behind the last contact the clock may be before the copy closes.
    static let slack: TimeInterval = 5 * 60

    struct Copy: Codable, Equatable, Sendable {
        var offer: PocketOffer
        /// When the Mac last answered for this copy, by this iPhone's clock.
        var lastContact: Date
        /// The highest `seq` the Mac has named. Nothing older is ever taken in this generation.
        var seq = 0
        /// The highest `seq` of a list that was opened here. No older one opens.
        var opened = 0
        /// The key it is sealed to is gone, so nothing opens it any more. The Mac may still turn it off,
        /// and a new one takes its place when it is turned on.
        var isLost = false

        /// Why it may not be opened now, going by how long ago the Mac was reached. Nil when it may.
        func problem(at now: Date) -> PocketError? {
            let since = now.timeIntervalSince(lastContact)
            // Clocks are set right by a few seconds all the time.
            if since < -PocketRecord.slack { return .clockBehind }
            return since > TimeInterval(offer.maxAgeDays) * 86_400 ? .tooOld : nil
        }
    }

    /// The owner asked for a copy, or for a new one, and no passkey had allowed it when the Mac was
    /// last asked.
    var isAsked = false
    /// The Mac said yes. One Face ID opens the grant, and then it is `copy`.
    var offer: PocketOffer?
    var copy: Copy?
    /// The generation that was turned off here while the Mac could not be told.
    var goodbye: Int?
    /// Why there is no copy any more, until the owner has seen it.
    var end: PocketEnd?
    /// The newest row of the gate's log this iPhone has seen. It outlives the copy.
    var head: PocketHead?
}

/// The sealed files of the copy and what is known of them, in Application Support/Pocket.
///
///     record.json   PocketRecord
///     index.json    the copy that opens
///     coming.json   a newer one whose lists are still to come
///     files/        sealed files, named by their SHA-256
///     arriving/     files that have come in part
///     outbox/       what was written here (`PocketOutbox`)
///
/// Every file can be read after the first unlock, so new files can be collected while the iPhone is
/// locked, and none of them can be opened without the copy key. Nothing here is in a backup.
actor PocketStore {
    nonisolated let folder: URL
    private let ticketSlot: any SecretSlot
    private var loaded: PocketRecord?
    /// The two lists as they are on disk, so that not each of thousands of files reads them again.
    private var opening: Listed?
    private var coming: Listed?

    private struct Listed {
        let index: PocketIndex
        let files: Set<PocketBlob>

        init(_ index: PocketIndex) {
            self.index = index
            files = Set(index.files)
        }
    }

    init(folder: URL, ticket: any SecretSlot) {
        self.folder = folder
        ticketSlot = ticket
    }

    static func live() -> PocketStore {
        PocketStore(
            folder: URL.applicationSupportDirectory.appending(path: "Pocket", directoryHint: .isDirectory),
            ticket: KeychainItem(
                service: "dev.eido.pocket", account: "ticket",
                access: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly))
    }

    private var recordFile: URL { folder.appending(path: "record.json") }
    private var indexFile: URL { folder.appending(path: "index.json") }
    private var comingFile: URL { folder.appending(path: "coming.json") }
    private var files: URL { folder.appending(path: "files", directoryHint: .isDirectory) }
    private var arriving: URL { folder.appending(path: "arriving", directoryHint: .isDirectory) }

    // MARK: - The record

    /// Throws `PocketError.damaged` when it is there and can't be read, as before the first unlock. That
    /// is no reason to forget the copy.
    func record() throws -> PocketRecord {
        if let loaded { return loaded }
        guard FileManager.default.fileExists(atPath: recordFile.path) else {
            loaded = PocketRecord()
            return PocketRecord()
        }
        guard let data = try? Data(contentsOf: recordFile) else { throw PocketError.damaged }
        // One that makes no sense says nothing. The gate then gives the grant again, and the files stay.
        let record = (try? JSONDecoder().decode(PocketRecord.self, from: data)) ?? PocketRecord()
        loaded = record
        return record
    }

    func update(_ change: @Sendable (inout PocketRecord) -> Void) throws {
        let before = try record()
        var after = before
        change(&after)
        guard after != before else { return }
        try PocketFiles.write(try JSONEncoder().encode(after), to: recordFile)
        loaded = after
    }

    func ticket() -> Data? { ticketSlot.read() }

    /// Takes an opened grant into use. The files of another generation go: the copy they belong to was
    /// turned off when this one was turned on.
    func adopt(_ offer: PocketOffer, ticket: Data, at now: Date) throws {
        let earlier = try record().copy
        let isSame = earlier?.offer.generation == offer.generation
            && earlier?.offer.credentialId == offer.credentialId
        if !isSame, let kept = newest(), !belongs(kept.index, to: offer) { removeCopy() }
        guard ticketSlot.write(ticket) else { throw PocketError.damaged }
        try update { record in
            record.copy = PocketRecord.Copy(
                offer: offer, lastContact: now, seq: isSame ? record.copy?.seq ?? 0 : 0,
                opened: isSame ? record.copy?.opened ?? 0 : 0)
            record.offer = nil
            record.isAsked = false
            record.end = nil
        }
    }

    private func belongs(_ index: PocketIndex, to offer: PocketOffer) -> Bool {
        index.generation == offer.generation && index.credentialId == offer.credentialId
    }

    /// The Mac answered for the copy of this generation. Only that moves the time of the last contact,
    /// and it is what opens the copy again after this iPhone's clock went back.
    func reached(generation: Int, at now: Date) throws {
        try update { record in
            if record.copy?.offer.generation == generation { record.copy?.lastContact = now }
        }
    }

    /// Whether the copy may be opened now, and which. Throws the reason when it may not.
    func door(at now: Date) throws -> (copy: PocketRecord.Copy, index: PocketIndex) {
        guard let copy = try record().copy, let index = index(), belongs(index, to: copy.offer)
        else { throw PocketError.noCopy }
        if let problem = copy.problem(at: now) { throw problem }
        return (copy, index)
    }

    /// Its list was opened. One from before the newest that was opened here is refused: whoever holds
    /// the files can put old ones back, and what is no longer in them would show again.
    func admit(seq: Int, generation: Int) throws {
        guard let copy = try record().copy, copy.offer.generation == generation else { throw PocketError.noCopy }
        guard seq >= copy.opened else { throw PocketError.older }
        try update { record in
            record.copy?.opened = seq
            record.copy?.isLost = false
        }
    }

    /// Nothing opens the copy of this generation any more.
    func lose(generation: Int) throws {
        try update { record in
            if record.copy?.offer.generation == generation { record.copy?.isLost = true }
        }
    }

    // MARK: - Files

    /// The copy that opens. Nil until the lists of the first one are here.
    func index() -> PocketIndex? { listed()?.index }

    private func listed() -> Listed? {
        if opening == nil { opening = Self.list(in: indexFile) }
        return opening
    }

    /// What the Mac said last.
    private func newest() -> Listed? {
        if coming == nil { coming = Self.list(in: comingFile) }
        return coming ?? listed()
    }

    private static func list(in file: URL) -> Listed? {
        guard let data = try? Data(contentsOf: file),
              let index = try? JSONDecoder().decode(PocketIndex.self, from: data), index.isSound
        else { return nil }
        return Listed(index)
    }

    /// Takes in what the Mac says the copy is now, and returns the files that are not here yet. A part
    /// that is no longer in it goes at once, before anything new has come and also while the iPhone is
    /// locked: the owner's rules may have closed it. Parts are few and mostly stay as they are, so the
    /// copy is used with the ones that are here while the others come.
    func begin(_ next: PocketIndex) throws -> [PocketBlob] {
        guard let copy = try record().copy, belongs(next, to: copy.offer), next.seq >= copy.seq
        else { throw PocketError.noCopy }
        try update { $0.copy?.seq = next.seq }
        if next == index() {
            forgetComing()
        } else {
            try PocketFiles.write(try JSONEncoder().encode(next), to: comingFile)
            coming = Listed(next)
        }
        try renew()
        return missing(for: next)
    }

    /// The newer copy opens in place of the one before as soon as its lists are here.
    private func renew() throws {
        if let next = coming, next.index.lists.allSatisfy({ has($0) }) {
            try PocketFiles.write(try JSONEncoder().encode(next.index), to: indexFile)
            opening = next
            forgetComing()
        }
        sweep()
    }

    private func forgetComing() {
        try? FileManager.default.removeItem(at: comingFile)
        coming = nil
    }

    /// How many files of the copy are still to come.
    func missing() -> Int { newest().map { missing(for: $0.index).count } ?? 0 }

    private func missing(for index: PocketIndex) -> [PocketBlob] { index.files.filter { !has($0) } }

    private func has(_ blob: PocketBlob) -> Bool { PocketFiles.size(files.appending(path: blob.sha256)) == blob.bytes }

    /// How much of a file has come so far.
    func arrived(_ blob: PocketBlob) -> Int {
        let file = arriving.appending(path: blob.sha256)
        guard let size = PocketFiles.size(file) else { return 0 }
        guard size < blob.bytes else {
            try? FileManager.default.removeItem(at: file)
            return 0
        }
        return size
    }

    /// Adds the next piece of a file. Once all of it is here it is checked against its name: true then.
    /// A file that is not the one named is dropped, and `PocketError.damaged` thrown.
    func add(_ piece: Data, to blob: PocketBlob, at offset: Int, generation: Int) throws -> Bool {
        guard try record().copy?.offer.generation == generation, let newest = newest(), newest.files.contains(blob)
        else { throw PocketError.noCopy }
        let part = arriving.appending(path: blob.sha256)
        guard offset + piece.count <= blob.bytes, offset == 0 || PocketFiles.size(part) == offset else {
            try? FileManager.default.removeItem(at: part)
            throw PocketError.damaged
        }
        guard offset + piece.count == blob.bytes else {
            try PocketFiles.append(piece, to: part, at: offset)
            return false
        }
        let whole = try offset == 0 ? piece : Data(contentsOf: part) + piece
        try? FileManager.default.removeItem(at: part)
        guard PocketFormat.sha256(whole) == blob.sha256 else { throw PocketError.damaged }
        try PocketFiles.write(whole, to: files.appending(path: blob.sha256))
        if newest.index.lists.contains(blob) { try renew() }
        return true
    }

    /// One sealed file, checked against its name. A damaged one is dropped, so that it is fetched again.
    func read(_ sha256: String) throws -> Data {
        guard PocketFormat.isSHA256(sha256) else { throw PocketError.damaged }
        let file = files.appending(path: sha256)
        guard let data = try? Data(contentsOf: file) else { throw PocketError.notHereYet }
        guard PocketFormat.sha256(data) == sha256 else {
            try? FileManager.default.removeItem(at: file)
            throw PocketError.damaged
        }
        return data
    }

    /// Leaves exactly the parts that the Mac named last. The lists of the copy that opens stay beside them
    /// until the newer ones are here.
    private func sweep() {
        guard let newest = newest() else { return }
        let named = Set(newest.files.map(\.sha256))
        let kept = named.union(index()?.lists.map(\.sha256) ?? [])
        for name in PocketFiles.names(in: files) where !kept.contains(name) {
            try? FileManager.default.removeItem(at: files.appending(path: name))
        }
        for name in PocketFiles.names(in: arriving) where !named.contains(name) {
            try? FileManager.default.removeItem(at: arriving.appending(path: name))
        }
    }

    // MARK: - The end

    /// Erases the copy, its key and its ticket. What was written here stays: it has a key of its own.
    /// With `generation`, only when the copy is still of that one.
    func erase(because end: PocketEnd, generation: Int? = nil) throws {
        let copy = try record().copy
        if let generation, copy?.offer.generation != generation { return }
        removeCopy()
        try update { record in
            if record.copy != nil { record.end = end }
            record.copy = nil
        }
    }

    private func removeCopy() {
        ticketSlot.delete()
        opening = nil
        coming = nil
        for item in [indexFile, comingFile, files, arriving] { try? FileManager.default.removeItem(at: item) }
    }
}

/// Files as everything under Pocket is written: whole or not at all, readable after the first unlock,
/// and in no backup.
enum PocketFiles {
    static func write(_ data: Data, to file: URL) throws {
        try makeFolder(for: file)
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    static func append(_ data: Data, to file: URL, at offset: Int) throws {
        if offset == 0 {
            try write(data, to: file)
            return
        }
        let handle = try FileHandle(forWritingTo: file)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: data)
    }

    static func size(_ file: URL) -> Int? {
        (try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? Int
    }

    static func names(in folder: URL) -> [String] {
        (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
    }

    /// Marks the folder each time it finds it unmarked, so none is in a backup, whichever was made first.
    private static func makeFolder(for file: URL) throws {
        var folder = file.deletingLastPathComponent()
        if !FileManager.default.fileExists(atPath: folder.path) {
            try FileManager.default.createDirectory(
                at: folder, withIntermediateDirectories: true,
                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        }
        guard try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup != true else { return }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
    }
}
