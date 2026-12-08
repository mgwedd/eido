import Foundation
import SQLite3

/// Why chat.db could not be used. Each maps to one reply code.
public enum ChatDBError: Error, Equatable {
  /// The file exists but this process may not read it (no Full Disk Access).
  case noFullDiskAccess
  /// A column or table the reader needs is missing.
  case schemaMismatch
  /// Anything else: no file, not a database, a failed query.
  case unavailable
}

private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// A value bound to a statement parameter.
enum SQLValue {
  case int(Int64)
  case text(String)
}

/// One read-only connection to chat.db. It is opened with `SQLITE_OPEN_READONLY`, so SQLite
/// refuses every write; the reader also never issues one.
final class ReadOnlyDatabase {
  private let handle: OpaquePointer

  /// Opens `path` read-only. The file is first opened with `open(2)` so a TCC refusal is told
  /// apart from a missing file: `EPERM` and `EACCES` mean no Full Disk Access.
  init(path: String) throws {
    let probe = Darwin.open(path, O_RDONLY | O_CLOEXEC)
    guard probe >= 0 else {
      throw errno == EPERM || errno == EACCES
        ? ChatDBError.noFullDiskAccess : ChatDBError.unavailable
    }
    Darwin.close(probe)
    var db: OpaquePointer?
    let opened = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, nil)
    guard opened == SQLITE_OK, let db else {
      if let db { sqlite3_close_v2(db) }
      throw Self.error(for: opened)
    }
    handle = db
    // Messages writes while the reader reads; a reader waits briefly instead of failing.
    sqlite3_busy_timeout(db, 2_000)
    // SQLite opens the file lazily: this first read is where a refused or broken file fails.
    do {
      _ = try rows("SELECT count(*) FROM sqlite_master") { _ in 0 }
    } catch {
      sqlite3_close_v2(db)
      throw error
    }
  }

  deinit { sqlite3_close_v2(handle) }

  private static func error(for code: Int32) -> ChatDBError {
    switch code & 0xff {
    case SQLITE_PERM, SQLITE_AUTH, SQLITE_CANTOPEN: return .noFullDiskAccess
    default: return .unavailable
    }
  }

  /// The column names of `table`, empty when the table does not exist.
  func columns(of table: String) throws -> Set<String> {
    // PRAGMA arguments cannot be bound; `table` only ever comes from `ChatSchema.required`.
    Set(try rows("PRAGMA table_info(\(table))") { $0.text(1) ?? "" })
  }

  /// Runs `sql` with `values` bound in order and maps every row.
  func rows<T>(_ sql: String, _ values: [SQLValue] = [], map: (Row) throws -> T) throws -> [T] {
    var statement: OpaquePointer?
    guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
      throw ChatDBError.unavailable
    }
    defer { sqlite3_finalize(statement) }
    for (index, value) in values.enumerated() {
      let position = Int32(index + 1)
      switch value {
      case .int(let number): sqlite3_bind_int64(statement, position, number)
      case .text(let string): sqlite3_bind_text(statement, position, string, -1, transient)
      }
    }
    var result: [T] = []
    while true {
      let step = sqlite3_step(statement)
      if step == SQLITE_DONE { break }
      guard step == SQLITE_ROW else { throw Self.error(for: step) }
      result.append(try map(Row(statement: statement)))
    }
    return result
  }

  /// Runs `body` inside one read transaction, so every query in it sees the same snapshot.
  func snapshot<T>(_ body: () throws -> T) throws -> T {
    _ = try rows("BEGIN") { _ in 0 }
    defer { _ = try? rows("COMMIT") { _ in 0 } }
    return try body()
  }
}

/// One result row, read by column index.
struct Row {
  let statement: OpaquePointer

  func int(_ column: Int32) -> Int64 { sqlite3_column_int64(statement, column) }

  func isNull(_ column: Int32) -> Bool { sqlite3_column_type(statement, column) == SQLITE_NULL }

  func optionalInt(_ column: Int32) -> Int64? { isNull(column) ? nil : int(column) }

  /// The column as UTF-8 text; nil when NULL.
  func text(_ column: Int32) -> String? {
    guard !isNull(column), let bytes = sqlite3_column_text(statement, column) else { return nil }
    let count = Int(sqlite3_column_bytes(statement, column))
    return String(decoding: UnsafeBufferPointer(start: bytes, count: count), as: UTF8.self)
  }

  /// The column's bytes; nil when NULL.
  func blob(_ column: Int32) -> Data? {
    guard !isNull(column) else { return nil }
    let count = Int(sqlite3_column_bytes(statement, column))
    guard count > 0, let bytes = sqlite3_column_blob(statement, column) else { return Data() }
    return Data(bytes: bytes, count: count)
  }
}
