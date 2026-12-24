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

  init(path: String) throws {
    // Ordinary permissions show here; a macOS privacy refusal shows only when the file is opened.
    guard Darwin.access(path, R_OK) == 0 else { throw Self.refusal(errno) }
    var db: OpaquePointer?
    let opened = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, nil)
    guard opened == SQLITE_OK, let db else {
      if let db { sqlite3_close_v2(db) }
      throw Self.openError(path)
    }
    handle = db
    // Messages writes while the reader reads; a reader waits briefly instead of failing.
    sqlite3_busy_timeout(db, 2_000)
    // SQLite opens the file lazily: this first read is where a refused or broken file fails. The
    // initialiser owns the connection now, so `deinit` closes it when this throws.
    do {
      _ = try rows("SELECT count(*) FROM sqlite_master") { _ in 0 }
    } catch {
      throw Self.openError(path)
    }
  }

  deinit { sqlite3_close_v2(handle) }

  /// Why SQLite could not read `path`. The file is opened directly only after SQLite failed:
  /// closing any descriptor of a file drops every lock this process holds on it, those of a read on
  /// another connection included.
  private static func openError(_ path: String) -> ChatDBError {
    let probe = Darwin.open(path, O_RDONLY | O_CLOEXEC)
    guard probe < 0 else {
      Darwin.close(probe)
      return .unavailable
    }
    return refusal(errno)
  }

  /// `EPERM` and `EACCES` mean no Full Disk Access; anything else, no such file included, does not.
  private static func refusal(_ code: Int32) -> ChatDBError {
    code == EPERM || code == EACCES ? .noFullDiskAccess : .unavailable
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
      guard step == SQLITE_ROW else { throw ChatDBError.unavailable }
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
