import Foundation
import SQLite3

/// One opened part of the copy: a SQLite file read straight from memory. Its bytes are never written
/// anywhere, and are overwritten when it closes.
///
/// The file is treated as if a stranger had made it. It is opened read-only, its schema is the one of
/// the format to the letter, its pages are checked before anything in them is used, and an authorizer
/// refuses every statement but plain reads with three functions.
/// `SQLITE_DBCONFIG_DEFENSIVE` can't be set from Swift, which imports no C function with variable
/// arguments; the authorizer refuses all that it guards against, and more.
///
/// Not safe to share: `PocketLibrary` uses it from one place at a time.
final class PocketDatabase {
    enum Value: Equatable, Sendable {
        case text(String)
        case integer(Int64)
    }

    private var db: OpaquePointer?
    private let memory: UnsafeMutableRawBufferPointer
    private var isClosed = false

    /// How much memory it takes.
    var bytes: Int { memory.count }

    /// Throws `PocketError.unreadable` for anything but a part called `name`.
    init(_ file: Data, name: String) throws {
        memory = UnsafeMutableRawBufferPointer.allocate(byteCount: max(file.count, 1), alignment: 16)
        memory.copyBytes(from: file)
        do {
            try open(count: file.count)
            try checkSchema()
            try checkPages()
            try lock()
            try checkName(name)
        } catch {
            close()
            throw PocketError.unreadable
        }
    }

    deinit { close() }

    private func close() {
        guard !isClosed else { return }
        isClosed = true
        // Every statement is finalized where it is made, so this always closes.
        sqlite3_close(db)
        db = nil
        if let start = memory.baseAddress { memset_s(start, memory.count, 0, memory.count) }
        memory.deallocate()
    }

    private func open(count: Int) throws {
        guard sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil)
                == SQLITE_OK,
              let db, count > 0, let start = memory.bindMemory(to: UInt8.self).baseAddress
        else { throw PocketError.unreadable }
        for (limit, value) in Self.limits { sqlite3_limit(db, limit, value) }
        // Without FREEONCLOSE and RESIZEABLE the memory stays this object's own, and its size stays.
        let read = sqlite3_deserialize(
            db, "main", start, Int64(count), Int64(count), UInt32(SQLITE_DESERIALIZE_READONLY))
        guard read == SQLITE_OK else { throw PocketError.unreadable }
        for pragma in Self.pragmas {
            guard sqlite3_exec(db, "PRAGMA \(pragma)", nil, nil, nil) == SQLITE_OK else { throw PocketError.unreadable }
        }
    }

    /// `mmap_size` is for files. It is turned off so that no build of SQLite looks for one here.
    private static let pragmas = [
        "trusted_schema=OFF", "query_only=ON", "cell_size_check=ON", "temp_store=MEMORY", "mmap_size=0",
    ]

    /// From here on only reads, the functions the app's own queries use, and the one question the search
    /// index asks about itself.
    private func lock() throws {
        let set = sqlite3_set_authorizer(
            db, { _, action, first, second, _, _ in PocketDatabase.verdict(action, first, second) }, nil)
        guard set == SQLITE_OK else { throw PocketError.unreadable }
    }

    private static let limits: [(Int32, Int32)] = [
        (SQLITE_LIMIT_ATTACHED, 0), (SQLITE_LIMIT_LENGTH, Int32(PocketFormat.mostOpenPartBytes)), (SQLITE_LIMIT_SQL_LENGTH, 20_000),
        (SQLITE_LIMIT_EXPR_DEPTH, 50), (SQLITE_LIMIT_COMPOUND_SELECT, 2), (SQLITE_LIMIT_TRIGGER_DEPTH, 1),
        (SQLITE_LIMIT_WORKER_THREADS, 0),
    ]

    private static func verdict(
        _ action: Int32, _ first: UnsafePointer<CChar>?, _ second: UnsafePointer<CChar>?
    ) -> Int32 {
        switch action {
        case SQLITE_SELECT, SQLITE_READ: return SQLITE_OK
        case SQLITE_FUNCTION:
            let name = second.map { String(cString: $0) } ?? ""
            return ["match", "snippet", "substr"].contains(name.lowercased()) ? SQLITE_OK : SQLITE_DENY
        case SQLITE_PRAGMA:
            return first.map { String(cString: $0) } == "data_version" && second == nil ? SQLITE_OK : SQLITE_DENY
        default: return SQLITE_DENY
        }
    }

    // MARK: - What it must be

    /// What makes an empty part: its kind, its name and the statement.
    static let made: [[String]] = [
        ["table", "meta", "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"],
        ["table", "items", """
            CREATE TABLE items (id INTEGER PRIMARY KEY, area TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL, \
            at TEXT, ends TEXT, title TEXT, who TEXT, body TEXT, thread TEXT, \
            shown TEXT NOT NULL CHECK (shown IN ('every','about','who','count')), facts TEXT NOT NULL)
            """],
        ["index", "items_at", "CREATE INDEX items_at ON items(at)"],
        ["index", "items_thread", "CREATE INDEX items_thread ON items(thread)"],
        ["table", "items_fts", """
            CREATE VIRTUAL TABLE items_fts USING fts5(title, who, body, content='items', content_rowid='id', \
            tokenize='unicode61 remove_diacritics 2')
            """],
    ]

    /// What SQLite and the search index add to that.
    private static let added: [[String]] = [
        ["index", "sqlite_autoindex_meta_1", ""],
        ["table", "items_fts_data", "CREATE TABLE 'items_fts_data'(id INTEGER PRIMARY KEY, block BLOB)"],
        ["table", "items_fts_idx",
         "CREATE TABLE 'items_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID"],
        ["table", "items_fts_docsize", "CREATE TABLE 'items_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB)"],
        ["table", "items_fts_config", "CREATE TABLE 'items_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID"],
    ]

    /// Everything a part holds, as `sqlite_master` keeps it.
    private static let schema = Set(made + added)

    /// Exactly the tables of the format: nothing missing, nothing beside them, nothing defined otherwise.
    private func checkSchema() throws {
        var found: Set<[String]> = []
        var count = 0
        try rows("SELECT type, name, sql FROM sqlite_master LIMIT 50") { row in
            count += 1
            // Only the gaps in a definition may differ: a line break is as good as a space.
            let sql = (row.text(2) ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
            found.insert([row.text(0) ?? "", row.text(1) ?? "", sql.replacingOccurrences(of: "( ", with: "(")])
        }
        guard found == Self.schema, count == Self.schema.count else { throw PocketError.unreadable }
    }

    /// SQLite's own check of its pages, for each table that has some. The search index is a view of four
    /// of them, and older versions of SQLite can't check one that is read-only.
    private func checkPages() throws {
        for table in ["meta", "items", "items_fts_data", "items_fts_idx", "items_fts_docsize", "items_fts_config"] {
            var answers: [String?] = []
            try rows("PRAGMA quick_check('\(table)')") { answers.append($0.text(0)) }
            guard answers == ["ok"] else { throw PocketError.unreadable }
        }
    }

    private func checkName(_ name: String) throws {
        var facts: [String: String] = [:]
        try rows("SELECT key, value FROM meta LIMIT 20") { row in
            if let key = row.text(0) { facts[key] = row.text(1) }
        }
        guard facts["format"] == "1", facts["name"] == name else { throw PocketError.unreadable }
    }

    // MARK: - Reading

    /// One row while it is being read.
    struct Row {
        fileprivate let statement: OpaquePointer

        func text(_ column: Int32) -> String? {
            guard sqlite3_column_type(statement, column) != SQLITE_NULL, let start = sqlite3_column_text(statement, column)
            else { return nil }
            let count = Int(sqlite3_column_bytes(statement, column))
            return String(decoding: UnsafeBufferPointer(start: start, count: count), as: UTF8.self)
        }

        func integer(_ column: Int32) -> Int64 { sqlite3_column_int64(statement, column) }
    }

    /// Runs one of the app's own queries. A value goes in only as a bound one, never as SQL.
    func rows(_ sql: String, _ values: [Value] = [], _ each: (Row) throws -> Void) throws {
        var prepared: OpaquePointer?
        guard let db, sqlite3_prepare_v2(db, sql, -1, &prepared, nil) == SQLITE_OK, let statement = prepared
        else { throw PocketError.unreadable }
        defer { sqlite3_finalize(statement) }
        for (index, value) in values.enumerated() {
            let place = Int32(index + 1)
            let bound = switch value {
            case .integer(let number): sqlite3_bind_int64(statement, place, number)
            case .text(let text): bind(text, to: statement, at: place)
            }
            guard bound == SQLITE_OK else { throw PocketError.unreadable }
        }
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW: try each(Row(statement: statement))
            case SQLITE_DONE: return
            default: throw PocketError.unreadable
            }
        }
    }

    private func bind(_ text: String, to statement: OpaquePointer, at place: Int32) -> Int32 {
        let bytes = Array(text.utf8)
        // SQLITE_TRANSIENT: SQLite takes a copy before the call returns.
        let copies = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        return bytes.withUnsafeBytes { raw in
            sqlite3_bind_text(
                statement, place, raw.bindMemory(to: CChar.self).baseAddress, Int32(bytes.count), copies)
        }
    }
}
