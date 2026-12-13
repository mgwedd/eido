import Darwin
import Foundation

// MARK: - EventKit agent (#1263)

/// The EventKit agent's start options. Every path is absolute; none can be changed by a peer.
///
/// The agent is the Helper's own LaunchAgent. macOS credits a calendar or reminders grant to the
/// process that runs, so a Helper the gate spawned was credited to node; the agent runs the
/// Helper itself, and the grant is on eido-helper.
public struct EventKitAgentOptions: Equatable {
  public var socket: String
  /// The idempotency journal's directory, made if missing. Absent means
  /// `EventKitAgentOptions.journalName` in the user's cache directory, apart from the session
  /// bridge's journal.
  public var idempotencyDir: String? = nil

  public init(socket: String, idempotencyDir: String? = nil) {
    self.socket = socket
    self.idempotencyDir = idempotencyDir
  }

  /// The default journal directory's name, apart from the session bridge's
  /// `IdempotencyJournal.directoryName`, so the two agents never share one.
  public static let journalName = "eido-helper-idempotency"

  /// Parses the flags after `--eventkit-agent`: `--socket <abs>` and an optional
  /// `--idempotency-dir <abs>`. Anything else, a repeated flag or a relative path is refused.
  static func parse(_ arguments: [String]) -> EventKitAgentOptions? {
    guard arguments.count % 2 == 0 else { return nil }
    var values: [String: String] = [:]
    for index in stride(from: 0, to: arguments.count, by: 2) {
      let flag = arguments[index]
      guard ["--socket", "--idempotency-dir"].contains(flag), values[flag] == nil else {
        return nil
      }
      values[flag] = arguments[index + 1]
    }
    guard let socket = values["--socket"],
      ([socket] + [values["--idempotency-dir"]].compactMap { $0 }).allSatisfy({
        $0.hasPrefix("/") && !$0.contains("\0")
      })
    else { return nil }
    return EventKitAgentOptions(socket: socket, idempotencyDir: values["--idempotency-dir"])
  }
}

/// Serves the EventKit ops and the build-hash `status` op, nothing else: a Things script, a
/// message send or a file op is `unknown_op` here. Holds no tokens and makes no approval, policy
/// or audit decision: the gate has made them before it calls.
public final class EventKitAgentHandler: FrameHandler, @unchecked Sendable {
  let eventKit: EventKitOps
  let journal: IdempotencyJournal?
  let operationSeconds: TimeInterval
  /// The SHA-256 of this process's own executable, which the gate checks against its pin before
  /// every call. Computed once at start, never from a peer's request.
  let buildSHA256: String

  /// `journal` holds the first outcome of each keyed write; without one a keyed write is
  /// refused (`unavailable`). `operationSeconds` is `BridgeLimits.operationSeconds`; tests
  /// shorten it.
  @MainActor public init(
    store: @escaping @MainActor () -> CalendarStore, buildSHA256: String,
    journal: IdempotencyJournal? = nil,
    operationSeconds: TimeInterval = BridgeLimits.operationSeconds
  ) {
    self.eventKit = EventKitOps(store)
    self.journal = journal
    self.operationSeconds = operationSeconds
    self.buildSHA256 = buildSHA256
  }

  public func handle(_ body: Data) async -> Data {
    let request: BridgeRequest
    do {
      request = try BridgeRequest.parse(body)
    } catch {
      return BridgeFrame.failure(error as? BridgeFailure ?? .invalidRequest)
    }
    switch request {
    case .status:
      return BridgeFrame.status(buildSHA256: buildSHA256)
    case .eventKit(let data, let key):
      return await serveEventKit(
        data, key: key, eventKit: eventKit, journal: journal, operationSeconds: operationSeconds)
    case .things, .messagesSend, .file:
      return BridgeFrame.failure(.unknownOp)
    }
  }
}

/// Hashes the running executable, opens the journal and starts listening. Only this agent's own
/// user may connect: the gate runs as the owner, as the agent does. Any failure stops the start.
@MainActor public func startEventKitAgent(
  _ options: EventKitAgentOptions, credentials: PeerCredentials = SocketPeerCredentials(),
  buildSHA256: String? = runningBinarySHA256(),
  store: @escaping @MainActor () -> CalendarStore
) throws -> BridgeServer<EventKitAgentHandler> {
  guard let buildSHA256 else { throw BridgeStartError.buildHashUnavailable }
  let journal = try openAgentJournal(options)
  let handler = EventKitAgentHandler(store: store, buildSHA256: buildSHA256, journal: journal)
  let server = BridgeServer(
    path: options.socket, peerUID: geteuid(), credentials: credentials, handler: handler)
  try server.start()
  return server
}

private func openAgentJournal(_ options: EventKitAgentOptions) throws -> IdempotencyJournal {
  if let directory = options.idempotencyDir {
    let url = URL(fileURLWithPath: directory)
    return try IdempotencyJournal.open(
      parent: url.deletingLastPathComponent().path, name: url.lastPathComponent)
  }
  guard let parent = PinnedExecutable.defaultParent() else {
    throw BridgeStartError.idempotencyJournalFailed
  }
  return try IdempotencyJournal.open(parent: parent, name: EventKitAgentOptions.journalName)
}
