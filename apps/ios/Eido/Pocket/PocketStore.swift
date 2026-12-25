import Foundation
import Security

/// Why this iPhone has no copy any more.
enum PocketEnd: String, Codable, Sendable {
    case turnedOffOnMac
    case turnedOffHere
    /// This iPhone is no longer one of eido's.
    case removed
    /// Face ID was set up anew, which ended the key that opened it.
    case faceChanged
}

/// A copy the Mac turned on, sealed to this iPhone (`GatePocketMine` with state `on`).
struct PocketOffer: Codable, Equatable, Sendable {
    let credentialId: String
    let generation: Int
    var maxAgeDays: Int
    /// The `PocketGrant`, sealed to the copy key.
    let sealed: Data
}

/// What this iPhone knows of its copy between launches. Nothing in it is secret: the grant is sealed.
struct PocketRecord: Codable, Equatable, Sendable {
    /// How far behind the last contact the clock may be before the copy closes.
    static let slack: TimeInterval = 5 * 60

    struct Copy: Codable, Equatable, Sendable {
        var offer: PocketOffer
        /// When the Mac last answered for this copy, by this iPhone's clock.
        var lastContact: Date
        /// The highest `seq` whose files all arrived. Nothing older is ever taken in this generation.
        var seq = 0

        /// Why it may not be opened now, by how long ago the Mac was reached. Nil when it may.
        func problem(at now: Date) -> PocketError? {
            let since = now.timeIntervalSince(lastContact)
            // Clocks are set right by a few seconds all the time.
            if since < -PocketRecord.slack { return .clockBehind }
            return since > TimeInterval(offer.maxAgeDays) * 86_400 ? .tooOld : nil
        }
    }

    /// The owner asked for a copy, and the Mac had not said yes when it was last asked.
    var isAsked = false
    /// The Mac said yes. One Face ID opens the grant, and then it is `copy`.
    var offer: PocketOffer?
    var copy: Copy?
    /// The generation that was turned off here while the Mac could not be told.
    var goodbye: Int?
    /// Why there is no copy any more, until the owner has seen it.
    var end: PocketEnd?
}

/// The sealed files of the copy and what is known of them, in Application Support/Pocket.
///
///     record.json   PocketRecord
///     index.json    the copy that is whole
///     coming.json   the newer one whose files are being fetched
///     files/        sealed files, named by their SHA-256
///     arriving/     files that have come in part
///     outbox/       what was written here (`PocketOutbox`)
///
/// Every file can be read after the first unlock, so new files can be collected while the iPhone is
/// locked, and none of them can be opened without the copy key. Nothing here is in a backup.
actor PocketStore {
    let folder: URL
    private let ticketSlot: any SecretSlot
    private var loaded: PocketRecord?
    /// The files an open library reads. They stay until it closes, also when a newer copy is whole.
    private var held: Set<String> = []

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
        guard let record = try? JSONDecoder().decode(PocketRecord.self, from: data) else {
            // Nothing says any more whose files these are.
            removeCopy()
            loaded = PocketRecord()
            return PocketRecord()
        }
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

    /// Takes an opened grant into use. The files of an earlier generation go: the copy they belong to
    /// was turned off before this one was turned on.
    func adopt(_ offer: PocketOffer, ticket: Data, at now: Date) throws {
        let earlier = try record().copy
        if earlier?.offer.generation != offer.generation || earlier?.offer.credentialId != offer.credentialId {
            removeCopy()
        }
        guard ticketSlot.write(ticket) else { throw PocketError.damaged }
        try update { record in
            let isSame = record.copy?.offer.generation == offer.generation
                && record.copy?.offer.credentialId == offer.credentialId
            record.copy = PocketRecord.Copy(
                offer: offer, lastContact: now, seq: isSame ? record.copy?.seq ?? 0 : 0)
            record.offer = nil
            record.isAsked = false
            record.end = nil
        }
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
        guard let copy = try record().copy, let index = index(), index.generation == copy.offer.generation,
              index.credentialId == copy.offer.credentialId
        else { throw PocketError.noCopy }
        if let problem = copy.problem(at: now) { throw problem }
        return (copy, index)
    }

    // MARK: - Files

    /// The copy that is whole. Nil until the first one is.
    func index() -> PocketIndex? { Self.index(in: indexFile) }

    private static func index(in file: URL) -> PocketIndex? {
        guard let data = try? Data(contentsOf: file),
              let index = try? JSONDecoder().decode(PocketIndex.self, from: data), index.isSound
        else { return nil }
        return index
    }

    /// Starts, or goes on, fetching the files of `index`, and says which are not here yet. What came of
    /// it earlier counts, also after the app was closed.
    /// Nil when `index` is the copy that is here already, and whole.
    func begin(_ index: PocketIndex) throws -> [PocketBlob]? {
        let missing = self.missing(for: index)
        if missing.isEmpty, index == self.index() { return nil }
        try PocketFiles.write(try JSONEncoder().encode(index), to: comingFile)
        return missing
    }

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
        guard try record().copy?.offer.generation == generation else { throw PocketError.noCopy }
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
        return true
    }

    /// Makes `index` the copy, now that all its files are here, and drops the files of the one before.
    /// Until this line the earlier copy is whole and is the one that opens.
    func finish(_ index: PocketIndex) throws {
        guard let copy = try record().copy, copy.offer.generation == index.generation, index.seq >= copy.seq
        else { throw PocketError.noCopy }
        guard missing(for: index).isEmpty else { throw PocketError.damaged }
        // First, so that a stop between the two lines never lets an older copy back in.
        try update { $0.copy?.seq = index.seq }
        try PocketFiles.write(try JSONEncoder().encode(index), to: indexFile)
        try? FileManager.default.removeItem(at: comingFile)
        sweep()
    }

    /// One sealed file, checked against its name. A damaged one is dropped, so that it is fetched again.
    func read(_ sha256: String) throws -> Data {
        guard PocketFormat.isSHA256(sha256) else { throw PocketError.damaged }
        let file = files.appending(path: sha256)
        guard let data = try? Data(contentsOf: file) else { throw PocketError.damaged }
        guard PocketFormat.sha256(data) == sha256 else {
            try? FileManager.default.removeItem(at: file)
            throw PocketError.damaged
        }
        return data
    }

    /// Keeps the files of `index` while a library reads them.
    func hold(_ index: PocketIndex) { held = Set(index.files.map(\.sha256)) }

    func release() {
        held = []
        sweep()
    }

    /// Drops every file that no copy names: not the whole one, not the one on its way, and not the one
    /// an open library reads.
    private func sweep() {
        guard let index = index() else { return }
        let coming = Set(Self.index(in: comingFile)?.files.map(\.sha256) ?? [])
        let kept = held.union(coming).union(index.files.map(\.sha256))
        for name in PocketFiles.names(in: files) where !kept.contains(name) {
            try? FileManager.default.removeItem(at: files.appending(path: name))
        }
        for name in PocketFiles.names(in: arriving) where !coming.contains(name) {
            try? FileManager.default.removeItem(at: arriving.appending(path: name))
        }
    }

    // MARK: - The end

    /// Erases the copy and its ticket. What was written here stays: it is sealed to the copy key, not to
    /// the copy. With `generation`, only when the copy is still of that one.
    func erase(because end: PocketEnd, generation: Int? = nil) throws {
        let copy = try record().copy
        if let generation, copy?.offer.generation != generation { return }
        removeCopy()
        try update { record in
            if record.copy != nil { record.end = end }
            record.copy = nil
            record.offer = nil
            record.isAsked = false
        }
    }

    private func removeCopy() {
        ticketSlot.delete()
        held = []
        for item in [indexFile, comingFile, files, arriving] { try? FileManager.default.removeItem(at: item) }
    }

    /// Erases everything, the outbox too.
    func eraseAll() {
        removeCopy()
        try? FileManager.default.removeItem(at: folder)
        loaded = nil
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
