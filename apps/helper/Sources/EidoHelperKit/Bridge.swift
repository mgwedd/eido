import CryptoKit
import Darwin
import Dispatch
import Foundation

// MARK: - Mode switch

/// The bridge's start options. Every path is absolute; none can be changed by a peer.
public struct BridgeOptions: Equatable {
  public var socket: String
  public var peerUser: String
  public var thingsScripts: String
  public var fileHelper: String
  public var fileHelperSHA256: String
  /// The owner's approved file roots list (#865). Absent means no root is approved, so every
  /// file op is refused.
  public var fileRoots: String? = nil
  /// Where the private copy of the file helper is made (#866). Absent means the user's cache
  /// directory (`PinnedExecutable.defaultParent`).
  public var fileHelperCopyDir: String? = nil
  /// The idempotency journal's directory (#911), made if missing; its parent must pass the
  /// same checks as the copy directory. Absent means `IdempotencyJournal.directoryName` in the
  /// user's cache directory.
  public var idempotencyDir: String? = nil
  /// The on-device model socket (#1064), served beside the bridge socket for one other user:
  /// the data plane, which holds prompts the gate must never see. Both flags or neither.
  public var inference: InferenceOptions? = nil
}

/// Where the on-device model is served and for whom.
public struct InferenceOptions: Equatable {
  public var socket: String
  public var peerUser: String
  public init(socket: String, peerUser: String) {
    self.socket = socket
    self.peerUser = peerUser
  }
}

/// How the executable runs, chosen from its arguments only.
public enum HelperMode: Equatable {
  /// One request on stdin, one response on stdout; exits when its parent (the gate) exits.
  case request
  /// The hand-run permission setup.
  case authorize
  /// The session bridge: an agent that serves fixed ops on a Unix socket until SIGTERM.
  case bridge(BridgeOptions)

  public static func parse(_ arguments: [String]) -> HelperMode? {
    if arguments.isEmpty { return .request }
    if arguments == ["--authorize"] { return .authorize }
    guard arguments.first == "--bridge", arguments.count % 2 == 1 else { return nil }
    var values: [String: String] = [:]
    for index in stride(from: 1, to: arguments.count, by: 2) {
      let flag = arguments[index]
      guard
        [
          "--socket", "--peer-user", "--things-scripts", "--file-helper", "--file-helper-sha256",
          "--file-roots", "--file-helper-copy-dir", "--idempotency-dir", "--inference-socket",
          "--inference-peer-user",
        ].contains(flag), values[flag] == nil
      else { return nil }
      values[flag] = arguments[index + 1]
    }
    guard let socket = values["--socket"], let peerUser = values["--peer-user"],
      let scripts = values["--things-scripts"], let helper = values["--file-helper"],
      let sha256 = values["--file-helper-sha256"],
      ([socket, scripts, helper]
        + [
          values["--file-roots"], values["--file-helper-copy-dir"], values["--idempotency-dir"],
          values["--inference-socket"],
        ]
        .compactMap { $0 }).allSatisfy({
        $0.hasPrefix("/") && !$0.contains("\0")
      }),
      !peerUser.isEmpty, isSHA256(sha256)
    else { return nil }
    // The on-device model's socket and its peer come together or not at all.
    var inference: InferenceOptions?
    switch (values["--inference-socket"], values["--inference-peer-user"]) {
    case (nil, nil): inference = nil
    case (let path?, let user?) where !user.isEmpty: inference = InferenceOptions(socket: path, peerUser: user)
    default: return nil
    }
    let roots = values["--file-roots"]
    return .bridge(
      BridgeOptions(
        socket: socket, peerUser: peerUser, thingsScripts: scripts, fileHelper: helper,
        fileHelperSHA256: sha256, fileRoots: roots,
        fileHelperCopyDir: values["--file-helper-copy-dir"],
        idempotencyDir: values["--idempotency-dir"], inference: inference))
  }

  /// Only request mode ends with its parent. The bridge is started by launchd and lives
  /// until SIGTERM.
  public var watchesParent: Bool { self == .request }
}

func isSHA256(_ value: String) -> Bool {
  value.range(of: #"^[0-9a-f]{64}\z"#, options: .regularExpression) != nil
}

func sha256Hex(_ data: Data) -> String {
  SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

/// The SHA-256 of the executable this process was started from, as lower-case hex (#964). The
/// bridge and the Helper are one binary, so this is the digest the gate pins as
/// `EIDO_EVENTKIT_HELPER_SHA256`. Nil when the path cannot be read.
public func runningBinarySHA256() -> String? {
  var size: UInt32 = 0
  _ = _NSGetExecutablePath(nil, &size)
  var buffer = [CChar](repeating: 0, count: Int(size))
  guard _NSGetExecutablePath(&buffer, &size) == 0,
    let bytes = try? Data(contentsOf: URL(fileURLWithPath: String(cString: buffer)))
  else { return nil }
  return sha256Hex(bytes)
}

// MARK: - Peer credentials

/// Reads the identity of the process at the other end of a connected Unix socket.
public protocol PeerCredentials: Sendable {
  func uid(of socket: Int32) -> uid_t?
}

/// The kernel's record of the peer's effective uid, captured when it connected (`getpeereid`).
public struct SocketPeerCredentials: PeerCredentials {
  public init() {}
  public func uid(of socket: Int32) -> uid_t? {
    var uid: uid_t = 0
    var gid: gid_t = 0
    return getpeereid(socket, &uid, &gid) == 0 ? uid : nil
  }
}

/// Resolves a user name to its uid once, at start.
public func userID(named name: String) -> uid_t? {
  var entry = passwd()
  var result: UnsafeMutablePointer<passwd>?
  var buffer = [CChar](repeating: 0, count: 16_384)
  guard getpwnam_r(name, &entry, &buffer, buffer.count, &result) == 0, result != nil else {
    return nil
  }
  return entry.pw_uid
}

// MARK: - Child processes

public enum ProcessOutcome: Equatable {
  case exited(status: Int32, stdout: Data, stderr: Data)
  case timedOut
  case overflow
  case failedToStart
}

/// Runs one child with no shell. The bridge decides every argument; peers supply none of them.
public protocol ProcessRunner: Sendable {
  func run(
    executable: String, arguments: [String], environment: [String: String], stdin: Data,
    outputLimit: Int, timeout: TimeInterval
  ) -> ProcessOutcome
}

public struct SystemProcessRunner: ProcessRunner {
  public init() {
    // A child that exits before reading all of stdin must not take the bridge down with it.
    signal(SIGPIPE, SIG_IGN)
  }

  public func run(
    executable: String, arguments: [String], environment: [String: String], stdin: Data,
    outputLimit: Int, timeout: TimeInterval
  ) -> ProcessOutcome {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    process.environment = environment
    process.currentDirectoryURL = URL(fileURLWithPath: "/")
    let input = Pipe()
    let output = Pipe()
    let errors = Pipe()
    process.standardInput = input
    process.standardOutput = output
    process.standardError = errors
    do { try process.run() } catch { return .failedToStart }
    let end = (write: input.fileHandleForWriting, out: output.fileHandleForReading,
      err: errors.fileHandleForReading)
    defer { [end.write, end.out, end.err].forEach { try? $0.close() } }
    // Every pipe end is non-blocking and every loop stops at the deadline, so a grandchild that
    // keeps a pipe open cannot hold this thread past it.
    let deadline = Date().addingTimeInterval(timeout)
    for fd in [end.write, end.out, end.err].map(\.fileDescriptor) {
      _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
    }
    let stopChild = {
      if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
    let collected = Collected()
    let group = DispatchGroup()
    DispatchQueue.global().async(group: group) {
      feed(end.write.fileDescriptor, stdin, until: deadline)
      try? end.write.close()
    }
    DispatchQueue.global().async(group: group) {
      collected.stdout = drain(end.out.fileDescriptor, keep: outputLimit, until: deadline) {
        collected.overflow = true
        stopChild()
      }
    }
    DispatchQueue.global().async(group: group) {
      // Kept only to recognise the Automation refusal; never returned to the peer.
      collected.stderr = drain(end.err.fileDescriptor, keep: 65_536, until: deadline) {}
    }
    group.wait()
    if collected.overflow {
      process.waitUntilExit()
      return .overflow
    }
    if Date() >= deadline {
      stopChild()
      process.waitUntilExit()
      return .timedOut
    }
    // Output is closed, so the child is exiting; wait for it only up to the deadline.
    while process.isRunning, Date() < deadline { usleep(10_000) }
    guard !process.isRunning else {
      stopChild()
      process.waitUntilExit()
      return .timedOut
    }
    let status = process.terminationReason == .exit ? process.terminationStatus : -1
    return .exited(status: status, stdout: collected.stdout, stderr: collected.stderr)
  }
}

/// Written by the reader blocks and read only after the dispatch group finishes.
private final class Collected: @unchecked Sendable {
  var stdout = Data()
  var stderr = Data()
  var overflow = false
}

/// Waits until `fd` is ready for `events` or the deadline passes. False means the deadline.
private func ready(_ fd: Int32, _ events: Int16, until deadline: Date) -> Bool {
  while true {
    let left = deadline.timeIntervalSinceNow
    guard left > 0 else { return false }
    var entry = pollfd(fd: fd, events: events, revents: 0)
    let result = poll(&entry, 1, Int32(min(left, 1) * 1000) + 1)
    if result > 0 { return true }
    if result < 0, errno != EINTR { return true }
  }
}

/// Writes `data` to a non-blocking descriptor until done, the reader goes away, or the deadline.
private func feed(_ fd: Int32, _ data: Data, until deadline: Date) {
  var offset = 0
  while offset < data.count {
    let sent = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress! + offset, data.count - offset) }
    if sent > 0 {
      offset += sent
    } else if sent < 0, errno == EAGAIN || errno == EINTR {
      guard ready(fd, Int16(POLLOUT), until: deadline) else { return }
    } else {
      return
    }
  }
}

/// Reads a non-blocking descriptor to end of file or the deadline, keeping at most `keep`
/// bytes. Past that, `onOverflow` runs once and the read stops.
private func drain(_ fd: Int32, keep: Int, until deadline: Date, onOverflow: () -> Void) -> Data {
  var data = Data()
  var buffer = [UInt8](repeating: 0, count: 65_536)
  while true {
    let count = read(fd, &buffer, buffer.count)
    if count < 0, errno == EAGAIN || errno == EINTR {
      guard ready(fd, Int16(POLLIN), until: deadline) else { return data }
      continue
    }
    if count <= 0 { return data }
    guard data.count + count <= keep else {
      onOverflow()
      return data
    }
    data.append(buffer, count: count)
  }
}

// MARK: - Fixed op table

/// A pinned Things script: the SHA-256 of its exact bytes and the number of arguments the gate
/// passes it (`packages/gate/src/internal/things/things-adapter.ts`, `things-writers.ts`).
public struct ThingsScript: Equatable {
  public let sha256: String
  public let argc: Int
}

public enum ThingsScripts {
  /// The scripts in `packages/gate/src/internal/things/scripts/`, by file name without
  /// `.applescript`. A changed script needs a new hash here and a new bridge build.
  public static let table: [String: ThingsScript] = [
    "add-project": .init(
      sha256: "7249f51cb0579ffbd0b0e3318a9922ee3c428c3870ed91e90d7ecdcbbb3aa5ed", argc: 7),
    "add-todo": .init(
      sha256: "8119fc71699fd4af98cfbdbbc157913ed944a35b2b3e343e3ee1224082bfd5ea", argc: 6),
    "cancel-todo": .init(
      sha256: "43aee049e865ca8281dfbbe4dd9632f580aac13a507eda3619090a3fbb65225a", argc: 1),
    "complete-todo": .init(
      sha256: "7add17bfaf9345775b29c8d96bf0a466461c3739eb35bb17ad1ffd6953c95363", argc: 1),
    "get-project": .init(
      sha256: "6bfc1420ec7ce50cf67f60ddf439eb3b36523647360952b26e38a9976958fc00", argc: 1),
    "get-todo": .init(
      sha256: "26a7d607992e9d6a3ee854120210dcbebdb25e1dd119a04cee34e00687b6746e", argc: 1),
    "list-areas": .init(
      sha256: "9a55833b22dc537d9472b9f97e625d0c24f898e88bb9ce275bc47dbc193ef390", argc: 0),
    "list-deadline": .init(
      sha256: "05e2d9711cc7e01060f5a90d8a6b4a88cbd2976e4d9ca9d60dfd42ff487a1d1c", argc: 1),
    "list-projects": .init(
      sha256: "c23bc2cb30d1bcffbbbbe64313cb70a6fb2fb8b0adc4505695725986a11dfd75", argc: 1),
    "list-tags": .init(
      sha256: "2a7a7f473f2cbfd0abcdfecd11b192a43bc438b2bc4d68ecfea2d371ceb5bcbe", argc: 0),
    "list-todos": .init(
      sha256: "bb4515744a8f4cc4cc4494afb158e79a8a493c0085509605fdbafc044185af84", argc: 1),
    "schedule-todo": .init(
      sha256: "864798ef4c98f3f1f997ce347335008043b4827aa7a6abb3b30448a3436b8512", argc: 2),
    "update-todo": .init(
      sha256: "447f30b4ee81751a6743478f33f37fbc99ae56f5d0c0bf91c5a3a04c73ae05f4", argc: 9),
  ]

  /// The scripts that change Things. Only these are covered by an idempotency key; a read
  /// script always runs.
  public static let writes: Set<String> = [
    "add-project", "add-todo", "cancel-todo", "complete-todo", "schedule-todo", "update-todo",
  ]

  public static let osascript = "/usr/bin/osascript"
  public static let outputLimit = 5 * 1024 * 1024
  public static let timeout: TimeInterval = 10

  /// Reads every pinned script from `directory` once and checks its bytes against the table.
  /// The bridge then runs only these in-memory bytes, so a file changed later is never run.
  public static func load(directory: String) throws -> [String: Data] {
    var loaded: [String: Data] = [:]
    for (id, pin) in table {
      let url = URL(fileURLWithPath: directory).appendingPathComponent("\(id).applescript")
      guard let bytes = try? Data(contentsOf: url), sha256Hex(bytes) == pin.sha256 else {
        throw BridgeStartError.thingsScriptsMismatch
      }
      loaded[id] = bytes
    }
    return loaded
  }
}

public enum BridgeLimits {
  /// The longest the bridge spends on one EventKit or file-helper op once it has the request:
  /// for a file op, the approved-roots check, the helper copy check and the child together.
  /// The gate waits `bridgeTimeout(30_000)`: 10 s to send the request, this, 10 s to read the
  /// reply and a 5 s margin (`packages/gate/src/internal/session-bridge/client.ts`), so it
  /// must stay at or below 30 s.
  public static let operationSeconds: TimeInterval = 30
}

/// Tells the first of two racers to finish from the second.
private final class Settled: @unchecked Sendable {
  private let lock = NSLock()
  private var settled = false
  func first() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if settled { return false }
    settled = true
    return true
  }
}

/// `work`'s answer, or nil once `limit` seconds have passed first. `work` cannot be cancelled
/// (an EventKit call, a blocked system call), so past the limit it keeps running and its answer
/// goes to `afterLimit`, where the journal can still record what the write did.
func within<Answer: Sendable>(
  _ limit: TimeInterval, work: @escaping @Sendable () async -> Answer,
  afterLimit: @escaping @Sendable (Answer) -> Void
) async -> Answer? {
  let settled = Settled()
  return await withCheckedContinuation { continuation in
    let timer = Task.detached {
      try? await Task.sleep(nanoseconds: UInt64(max(limit, 0) * 1_000_000_000))
      if settled.first() { continuation.resume(returning: nil) }
    }
    Task.detached {
      let answer = await work()
      timer.cancel()
      if settled.first() { continuation.resume(returning: answer) } else { afterLimit(answer) }
    }
  }
}

/// Runs the EventKit ops exactly as request mode does. The store is created on first use, so
/// a bridge that never serves an EventKit op never opens EventKit.
@MainActor final class EventKitOps {
  private let make: () -> CalendarStore
  private var store: CalendarStore?
  init(_ make: @escaping () -> CalendarStore) { self.make = make }
  func handle(_ request: Data) async -> Data {
    let store = self.store ?? make()
    self.store = store
    return await HelperService(store: store).handle(request).data()
  }
}

/// Turns one request frame body into one response body. The bridge and the on-device model
/// socket each have their own, so a socket serves only its own ops.
public protocol FrameHandler: Sendable {
  func handle(_ body: Data) async -> Data
}

/// Turns one request body into one response body. Holds no tokens and makes no approval,
/// policy or audit decision: the gate has made them before it calls.
public final class BridgeHandler: FrameHandler, @unchecked Sendable {
  let scripts: [String: Data]
  let fileHelper: PinnedExecutable
  let roots: any RootAdmission
  let runner: ProcessRunner
  let eventKit: EventKitOps
  let journal: IdempotencyJournal?
  let operationSeconds: TimeInterval
  /// The SHA-256 of this process's own executable, answered to a status op (#964). Computed once
  /// when the bridge starts, never from a peer's request.
  let buildSHA256: String
  let log: @Sendable (String) -> Void

  /// `journal` holds the first outcome of each keyed write. Without one a write that carries a
  /// key is refused (`unavailable`), because the bridge cannot promise it runs once.
  /// `operationSeconds` is `BridgeLimits.operationSeconds`; tests shorten it. `buildSHA256` is
  /// `runningBinarySHA256()` in the running bridge.
  @MainActor public init(
    scripts: [String: Data], fileHelper: PinnedExecutable, roots: any RootAdmission,
    runner: ProcessRunner, store: @escaping @MainActor () -> CalendarStore,
    buildSHA256: String, journal: IdempotencyJournal? = nil,
    operationSeconds: TimeInterval = BridgeLimits.operationSeconds,
    log: @escaping @Sendable (String) -> Void = { BridgeLog.standardError($0) }
  ) {
    self.log = log
    self.journal = journal
    self.buildSHA256 = buildSHA256
    self.operationSeconds = operationSeconds
    self.scripts = scripts
    self.fileHelper = fileHelper
    self.roots = roots
    self.runner = runner
    self.eventKit = EventKitOps(store)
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
      if let early = claim(key) { return early }
      let eventKit = self.eventKit
      let journal = self.journal
      let answer = await within(
        operationSeconds, work: { await eventKit.handle(data) },
        afterLimit: { late in if let key { journal?.complete(key, response: late) } })
      // Past the limit the write may still finish, so the gate must not read this as proof that
      // nothing ran.
      guard let answer else { return BridgeFrame.failure(.timeout) }
      record(key, answer)
      return answer
    case .things(let id, let sha256, let argv, let key):
      guard let pin = ThingsScripts.table[id], pin.sha256 == sha256, let source = scripts[id]
      else { return BridgeFrame.failure(.unknownScript) }
      guard argv.count == pin.argc else { return BridgeFrame.failure(.invalidRequest) }
      if let early = claim(key) { return early }
      let answer = await runThings(source: source, argv: argv)
      record(key, answer)
      return answer
    case .file(let op, let target, let stdin, let sha256):
      return await runFile(op: op, target: target, stdin: stdin, sha256: sha256)
    }
  }

  /// The answer to send at once for a keyed write that must not run: its first outcome, or a
  /// refusal code. Nil means run it (it is not keyed, or this is the key's first request).
  private func claim(_ key: String?) -> Data? {
    guard let key else { return nil }
    guard let journal else { return BridgeFrame.failure(.unavailable) }
    switch journal.claim(key) {
    case .run: return nil
    case .replay(let first): return first
    case .refuse(let code): return BridgeFrame.failure(code)
    }
  }

  private func record(_ key: String?, _ answer: Data) {
    if let key { journal?.complete(key, response: answer) }
  }

  private func runThings(source: Data, argv: [String]) async -> Data {
    let outcome = await offload {
      self.runner.run(
        executable: ThingsScripts.osascript, arguments: ["-"] + argv,
        environment: ["PATH": "/usr/bin:/bin"], stdin: source,
        outputLimit: ThingsScripts.outputLimit, timeout: ThingsScripts.timeout)
    }
    // A script killed at its time or output limit may already have changed Things, so the gate
    // must not read the answer as proof that nothing ran (#926, #1033).
    switch outcome {
    case .timedOut, .overflow: return BridgeFrame.failure(.timeout)
    default: break
    }
    guard case .exited(let status, let stdout, let stderr) = outcome else {
      return BridgeFrame.failure(.unavailable)
    }
    if status == 0 { return BridgeFrame.success(stdout: stdout) }
    let text = String(decoding: stderr, as: UTF8.self)
    return BridgeFrame.failure(
      text.contains("-1743") || text.contains("Not authorized to send Apple events")
        ? .automationDenied : .unavailable)
  }

  /// What the work before the file helper starts decided.
  private enum FilePreparation: Sendable {
    case rootNotApproved
    case notRun
    case ready(copy: String)
  }

  /// One budget covers the whole op: the approved-roots check, the helper copy check and the
  /// child, which gets what is left. The gate's wait counts `operationSeconds` and a 5 s margin
  /// and nothing else, so work before the child must come out of the child's time, and it is
  /// raced against the budget: a call there that never returns is answered `unavailable` at the
  /// limit, because nothing ran. The child starts only from the answer of that race, so work
  /// that finishes late starts nothing. A child killed at its deadline is answered `timeout`:
  /// it may already have changed the file system, as for an EventKit call at its limit.
  private func runFile(op: String, target: FileTarget, stdin: Data, sha256: String?) async -> Data {
    let deadline = Date().addingTimeInterval(operationSeconds)
    // A request pinned to another file helper is refused before anything else: the bridge
    // runs only the binary it was started with.
    if let sha256, sha256 != fileHelper.sha256 { return BridgeFrame.failure(.unavailable) }
    let budget = deadline.timeIntervalSinceNow
    guard budget > 0 else {
      log("file op not run: budget spent before the helper started")
      return BridgeFrame.failure(.unavailable)
    }
    let roots = self.roots
    let fileHelper = self.fileHelper
    let log = self.log
    let prepared = await within(
      budget,
      work: { () async -> FilePreparation in
        await self.offload { () -> FilePreparation in
          // The approved-roots check runs first: a root the owner has not approved never
          // reaches the file helper, which is not even started.
          guard roots.admits(target) else { return .rootNotApproved }
          // Only the private copy runs, and only while it is still the file made at start with
          // the pinned bytes. A copy that fails leaves one log line naming why, so a purged
          // cache directory or a changed copy is told apart from any other `unavailable`.
          switch fileHelper.verify() {
          case .verified(let path): return .ready(copy: path)
          case .failed(let reason):
            log("file helper copy not run: \(reason.rawValue)")
            return .notRun
          }
        }
      },
      // Finished late, the checks decided nothing: no child is started from their answer.
      afterLimit: { _ in })
    guard let prepared else {
      log("file op not run: a check before the helper started outlasted the budget")
      return BridgeFrame.failure(.unavailable)
    }
    let copy: String
    switch prepared {
    case .rootNotApproved: return BridgeFrame.failure(.rootNotApproved)
    case .notRun: return BridgeFrame.failure(.unavailable)
    case .ready(let path): copy = path
    }
    let left = deadline.timeIntervalSinceNow
    guard left > 0 else {
      log("file op not run: budget spent before the helper started")
      return BridgeFrame.failure(.unavailable)
    }
    let runner = self.runner
    let outcome = await self.offload {
      runner.run(
        executable: copy, arguments: [], environment: [:], stdin: stdin,
        outputLimit: FileOps.outputLimit(op), timeout: min(left, PinnedExecutable.timeout))
    }
    switch outcome {
    case .exited(0, let stdout, _): return BridgeFrame.success(stdout: stdout)
    case .timedOut: return BridgeFrame.failure(.timeout)
    default: return BridgeFrame.failure(.unavailable)
    }
  }

  /// Child processes block, so they run on a GCD thread rather than the Swift task pool.
  private func offload<T>(_ work: @escaping () -> T) async -> T {
    await withCheckedContinuation { continuation in
      DispatchQueue.global().async { continuation.resume(returning: work()) }
    }
  }
}

// MARK: - Server

public enum BridgeStartError: String, Error {
  case peerUserUnknown = "peer_user_unknown"
  case thingsScriptsMismatch = "things_scripts_mismatch"
  case fileHelperMismatch = "file_helper_mismatch"
  /// The approved file roots list is missing, unreadable, too large, or malformed.
  case fileRootsInvalid = "file_roots_invalid"
  /// The approved file roots list is a symbolic link, not a regular file, not owned by the
  /// bridge's user, or writable by group or others.
  case fileRootsUnsafe = "file_roots_unsafe"
  /// The directory for the file helper's private copy, or a directory above it, is a symbolic
  /// link, not owned by the bridge's user (or root, above it), or writable by group or others.
  case fileHelperCopyUnsafe = "file_helper_copy_unsafe"
  /// The private copy could not be made, or did not read back with the pin.
  case fileHelperCopyFailed = "file_helper_copy_failed"
  /// The idempotency journal's directory, or a directory above it, is a symbolic link, not
  /// owned by the bridge's user, writable by group or others, or carries an ACL entry for
  /// another principal.
  case idempotencyJournalUnsafe = "idempotency_journal_unsafe"
  /// The idempotency journal's directory could not be made or opened.
  case idempotencyJournalFailed = "idempotency_journal_failed"
  /// The bridge could not hash its own executable, so it has no build hash to report (#964).
  case buildHashUnavailable = "build_hash_unavailable"
  case socketFailed = "socket_failed"
}

/// The limits every socket server shares.
public enum BridgeServerLimits {
  public static let defaultMaxConnections = 8
  /// The whole request (header and body) must arrive within this, and each response write
  /// within it too.
  public static let ioTimeoutSeconds: TimeInterval = 10
}

/// Listens on a Unix socket and serves one request per connection to its handler.
public final class BridgeServer<Handler: FrameHandler>: @unchecked Sendable {

  let path: String
  let peerUID: uid_t
  let credentials: PeerCredentials
  let handler: Handler
  let maxConnections: Int
  let ioTimeout: TimeInterval
  private let idle = NSCondition()
  private var active = 0
  private var source: DispatchSourceRead?
  private var boundInode: ino_t?

  public init(
    path: String, peerUID: uid_t, credentials: PeerCredentials, handler: Handler,
    maxConnections: Int = BridgeServerLimits.defaultMaxConnections,
    ioTimeout: TimeInterval = BridgeServerLimits.ioTimeoutSeconds
  ) {
    self.ioTimeout = ioTimeout
    self.path = path
    self.peerUID = peerUID
    self.credentials = credentials
    self.handler = handler
    self.maxConnections = maxConnections
  }

  /// Binds the socket with mode 0600 and starts accepting. A stale socket at the path is
  /// replaced; a socket that still accepts connections (another bridge) or any other kind of
  /// file there is refused.
  public func start() throws {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
      throw BridgeStartError.socketFailed
    }
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
      raw.copyBytes(from: bytes)
    }
    var info = stat()
    if lstat(path, &info) == 0 {
      guard info.st_mode & S_IFMT == S_IFSOCK, !accepts(&address), unlink(path) == 0 else {
        throw BridgeStartError.socketFailed
      }
    }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw BridgeStartError.socketFailed }
    _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard bound == 0, chmod(path, 0o600) == 0, lstat(path, &info) == 0, listen(fd, 16) == 0,
      fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) == 0
    else {
      close(fd)
      if bound == 0 { unlink(path) }
      throw BridgeStartError.socketFailed
    }
    boundInode = info.st_ino
    let source = DispatchSource.makeReadSource(
      fileDescriptor: fd, queue: DispatchQueue(label: "eido.bridge.accept"))
    source.setEventHandler { [weak self] in self?.acceptPending(fd) }
    source.setCancelHandler { close(fd) }
    self.source = source
    source.resume()
  }

  /// Stops accepting and removes the socket, unless the path now holds another bridge's
  /// socket. Connections already accepted finish; `waitForConnections` waits for them.
  public func stop() {
    source?.cancel()
    source = nil
    var info = stat()
    if let inode = boundInode, lstat(path, &info) == 0, info.st_ino == inode {
      unlink(path)
    }
    boundInode = nil
  }

  /// Waits until no accepted connection is still being served, or the timeout passes. True
  /// means every connection finished.
  public func waitForConnections(timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    idle.lock()
    defer { idle.unlock() }
    while active > 0 {
      guard idle.wait(until: deadline) else { return active == 0 }
    }
    return true
  }

  private func acceptPending(_ listener: Int32) {
    while true {
      let fd = accept(listener, nil, nil)
      guard fd >= 0 else {
        // Out of descriptors: back off instead of spinning on a listener that stays readable.
        if errno == EMFILE || errno == ENFILE { usleep(100_000) }
        return
      }
      _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
      _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK)
      // Over the cap the connection is closed unread, so a flood cannot start threads.
      guard reserve() else {
        close(fd)
        continue
      }
      Thread {
        self.serve(fd)
        self.release()
      }.start()
    }
  }

  /// Serves one connection and closes it. The peer's uid is checked before any byte is read.
  func serve(_ fd: Int32) {
    defer { close(fd) }
    guard let uid = credentials.uid(of: fd), uid == peerUID else { return }
    var on: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    var timeout = interval(ioTimeout)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    let deadline = Date().addingTimeInterval(ioTimeout)
    guard let header = receive(fd, BridgeFrame.headerBytes, until: deadline) else { return }
    let length = BridgeFrame.length(header)
    guard length <= BridgeFrame.requestLimit else {
      send(fd, BridgeFrame.failure(.frameTooLarge))
      return
    }
    guard length > 0 else {
      send(fd, BridgeFrame.failure(.invalidRequest))
      return
    }
    guard let body = receive(fd, length, until: deadline) else { return }
    let response = wait(for: body)
    send(fd, response.count <= BridgeFrame.responseLimit ? response : BridgeFrame.failure(.unavailable))
  }

  private func wait(for body: Data) -> Data {
    let done = DispatchSemaphore(value: 0)
    let result = Collected()
    let handler = self.handler
    Task {
      result.stdout = await handler.handle(body)
      done.signal()
    }
    done.wait()
    return result.stdout
  }

  private func reserve() -> Bool {
    idle.lock()
    defer { idle.unlock() }
    guard active < maxConnections else { return false }
    active += 1
    return true
  }

  private func release() {
    idle.lock()
    active -= 1
    idle.broadcast()
    idle.unlock()
  }
}

extension BridgeServer where Handler == BridgeHandler {
  /// Deletes the file helper's private copy. Called after `waitForConnections`, once no
  /// accepted request can still run it.
  public func removeFileHelperCopy() {
    handler.fileHelper.remove()
  }
}

/// A socket timeout for `seconds`, never zero (which would mean no timeout).
private func interval(_ seconds: TimeInterval) -> timeval {
  let whole = Int(seconds)
  let micros = max(Int32((seconds - Double(whole)) * 1_000_000), whole == 0 ? 1 : 0)
  return timeval(tv_sec: whole, tv_usec: micros)
}

/// True when something is listening on the socket at `address`.
private func accepts(_ address: inout sockaddr_un) -> Bool {
  let probe = socket(AF_UNIX, SOCK_STREAM, 0)
  guard probe >= 0 else { return false }
  defer { close(probe) }
  return withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      connect(probe, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0
    }
  }
}

/// Reads exactly `count` bytes, or nil on end of file, an error, or the deadline. The deadline
/// covers the whole request, so a peer sending a byte at a time cannot hold the connection.
private func receive(_ fd: Int32, _ count: Int, until deadline: Date) -> Data? {
  var data = Data(count: count)
  var offset = 0
  while offset < count {
    let left = deadline.timeIntervalSinceNow
    guard left > 0 else { return nil }
    var timeout = interval(left)
    _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    let read = data.withUnsafeMutableBytes { raw in
      recv(fd, raw.baseAddress! + offset, count - offset, 0)
    }
    if read < 0, errno == EINTR { continue }
    guard read > 0 else { return nil }
    offset += read
  }
  return data
}

private func send(_ fd: Int32, _ body: Data) {
  let frame = BridgeFrame.encode(body)
  var offset = 0
  while offset < frame.count {
    let sent = frame.withUnsafeBytes { raw in
      Darwin.send(fd, raw.baseAddress! + offset, frame.count - offset, 0)
    }
    if sent < 0, errno == EINTR { continue }
    guard sent > 0 else { return }
    offset += sent
  }
}

/// Hashes the running executable for the `status` op (#964), resolves the peer user, loads and checks the pinned scripts, checks the file helper and
/// makes its private copy, loads the approved file roots list, and starts listening. Any failure stops the start; the bridge never serves with a partial table.
@MainActor public func startBridge(
  _ options: BridgeOptions, runner: ProcessRunner = SystemProcessRunner(),
  credentials: PeerCredentials = SocketPeerCredentials(),
  buildSHA256: String? = runningBinarySHA256(),
  store: @escaping @MainActor () -> CalendarStore
) throws -> BridgeServer<BridgeHandler> {
  guard let buildSHA256 else { throw BridgeStartError.buildHashUnavailable }
  guard let peerUID = userID(named: options.peerUser) else {
    throw BridgeStartError.peerUserUnknown
  }
  let scripts = try ThingsScripts.load(directory: options.thingsScripts)
  guard let copyParent = options.fileHelperCopyDir ?? PinnedExecutable.defaultParent() else {
    throw BridgeStartError.fileHelperCopyFailed
  }
  // Opened before the file helper's copy is made, so a refused start has nothing to remove.
  let journal = try openJournal(options)
  let fileHelper = try PinnedExecutable.install(
    source: options.fileHelper, sha256: options.fileHelperSHA256, parent: copyParent)
  do {
    let roots = try ApprovedRoots.atStart(options.fileRoots)
    let handler = BridgeHandler(
      scripts: scripts, fileHelper: fileHelper, roots: roots, runner: runner, store: store,
      buildSHA256: buildSHA256, journal: journal)
    let server = BridgeServer(
      path: options.socket, peerUID: peerUID, credentials: credentials, handler: handler)
    try server.start()
    return server
  } catch {
    // A refused start leaves no copy behind.
    fileHelper.remove()
    throw error
  }
}

/// The journal at `--idempotency-dir`, or in the user's cache directory when it is not given.
private func openJournal(_ options: BridgeOptions) throws -> IdempotencyJournal {
  if let directory = options.idempotencyDir {
    let url = URL(fileURLWithPath: directory)
    return try IdempotencyJournal.open(
      parent: url.deletingLastPathComponent().path, name: url.lastPathComponent)
  }
  guard let parent = PinnedExecutable.defaultParent() else {
    throw BridgeStartError.idempotencyJournalFailed
  }
  return try IdempotencyJournal.open(parent: parent)
}
