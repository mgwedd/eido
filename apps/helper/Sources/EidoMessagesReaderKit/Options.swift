import CryptoKit
import Foundation

/// `eido-messages-reader --socket <abs> --gate-uid <uid> [--db <abs>]`.
public struct ReaderOptions: Equatable {
  public var socket: String
  public var gateUID: uid_t
  public var database: String

  /// Parses the arguments after the program name. Each flag may appear once, paths must be
  /// absolute, and the gate's uid may not be the owner's: the owner would then reach every
  /// operation. Nil for anything else.
  public static func parse(_ arguments: [String], home: String, owner: uid_t) -> ReaderOptions? {
    guard arguments.count % 2 == 0 else { return nil }
    var values: [String: String] = [:]
    for index in stride(from: 0, to: arguments.count, by: 2) {
      let flag = arguments[index]
      guard ["--socket", "--gate-uid", "--db"].contains(flag), values[flag] == nil else {
        return nil
      }
      values[flag] = arguments[index + 1]
    }
    guard let socket = values["--socket"], socket.hasPrefix("/"),
      let uidText = values["--gate-uid"], uidText.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }),
      let gateUID = uid_t(uidText), gateUID != owner
    else { return nil }
    let database = values["--db"] ?? home + "/Library/Messages/chat.db"
    guard database.hasPrefix("/") else { return nil }
    return ReaderOptions(socket: socket, gateUID: gateUID, database: database)
  }
}

/// The SHA-256 of the executable this process was started from, as lower-case hex. Nil when it
/// cannot be read.
public func runningBinarySHA256() -> String? {
  var size: UInt32 = 0
  _ = _NSGetExecutablePath(nil, &size)
  var buffer = [CChar](repeating: 0, count: Int(size))
  guard _NSGetExecutablePath(&buffer, &size) == 0,
    let bytes = try? Data(contentsOf: URL(fileURLWithPath: String(cString: buffer)))
  else { return nil }
  return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}

/// Hashes the executable and starts listening. A failure stops the start.
public func startReader(_ options: ReaderOptions, buildSHA256: String? = runningBinarySHA256())
  throws -> ReaderServer
{
  guard let buildSHA256 else { throw ReaderStartError.buildHashUnavailable }
  let server = ReaderServer(
    path: options.socket, gateUID: options.gateUID,
    handler: ReaderHandler(databasePath: options.database, buildSHA256: buildSHA256))
  try server.start()
  return server
}
