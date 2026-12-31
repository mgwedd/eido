import Foundation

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

/// Why the reader would not start. Written to standard error as the code.
public enum ReaderStartError: String, Error {
  /// The command line is not `--socket <abs> --gate-uid <uid> [--gate-is-owner] [--db <abs>]`.
  case invalidArguments = "invalid_arguments"
  /// The reader could not hash its own executable.
  case buildHashUnavailable = "build_hash_unavailable"
  /// The socket's directory is a symbolic link, not a directory, not owned by the owner, or
  /// writable by group or others; or a socket of another user is at the path.
  case socketUnsafe = "socket_unsafe"
  case socketFailed = "socket_failed"
}

/// The server's limits.
public enum ReaderServerLimits {
  public static let maxConnections = 8
  /// The whole request must arrive within this, and the reply must be written within it.
  public static let ioTimeoutSeconds: TimeInterval = 10
}

/// Listens on a Unix socket and answers one request per connection. The peer's uid is read
/// before any byte: the gate may use every operation, the owner `status`, `doctor` and
/// `ask_contacts`, and any other uid is closed unread. When the gate runs as the owner (the login
/// stack) the owner's uid is the gate's, so it may use every operation.
public final class ReaderServer: @unchecked Sendable {
  let path: String
  let gateUID: uid_t
  let ownerUID: uid_t
  let credentials: PeerCredentials
  let handler: ReaderHandler
  let requestLimit: Int
  let responseLimit: Int
  let maxConnections: Int
  let ioTimeout: TimeInterval
  private let idle = NSCondition()
  private var active = 0
  private var source: DispatchSourceRead?
  private var bound: (device: dev_t, inode: ino_t)?

  public init(
    path: String, gateUID: uid_t, ownerUID: uid_t = getuid(),
    credentials: PeerCredentials = SocketPeerCredentials(), handler: ReaderHandler,
    requestLimit: Int = ReaderFrame.requestLimit, responseLimit: Int = ReaderFrame.responseLimit,
    maxConnections: Int = ReaderServerLimits.maxConnections,
    ioTimeout: TimeInterval = ReaderServerLimits.ioTimeoutSeconds
  ) {
    self.path = path
    self.gateUID = gateUID
    self.ownerUID = ownerUID
    self.credentials = credentials
    self.handler = handler
    self.requestLimit = requestLimit
    self.responseLimit = responseLimit
    self.maxConnections = maxConnections
    self.ioTimeout = ioTimeout
  }

  /// The peer a uid is, or nil for any other uid.
  func peer(_ uid: uid_t) -> Peer? {
    if uid == gateUID { return .gate }
    if uid == ownerUID { return .owner }
    return nil
  }

  /// Makes the socket's directory with mode 0700 when it is missing, checks it, binds the socket
  /// with mode 0600 and starts accepting. A stale socket of the owner is replaced; a socket that
  /// still accepts (another reader), a socket of another user or any other file is refused.
  public func start() throws {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
      throw ReaderStartError.socketFailed
    }
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
    let parent = URL(fileURLWithPath: path).deletingLastPathComponent().path
    if mkdir(parent, 0o700) != 0, errno != EEXIST { throw ReaderStartError.socketFailed }
    var directory = stat()
    guard lstat(parent, &directory) == 0 else { throw ReaderStartError.socketFailed }
    var info = stat()
    let existing: stat? = lstat(path, &info) == 0 ? info : nil
    try ReaderSocketSafety.check(directory: directory, existing: existing, owner: geteuid())
    if existing != nil {
      guard !accepts(&address), unlink(path) == 0 else { throw ReaderStartError.socketFailed }
    }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw ReaderStartError.socketFailed }
    _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
    let bindResult = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard bindResult == 0, chmod(path, 0o600) == 0, lstat(path, &info) == 0, listen(fd, 16) == 0,
      fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) == 0
    else {
      close(fd)
      if bindResult == 0 { unlink(path) }
      throw ReaderStartError.socketFailed
    }
    bound = (info.st_dev, info.st_ino)
    let source = DispatchSource.makeReadSource(
      fileDescriptor: fd, queue: DispatchQueue(label: "eido.messages-reader.accept"))
    source.setEventHandler { [weak self] in self?.acceptPending(fd) }
    source.setCancelHandler { close(fd) }
    self.source = source
    source.resume()
  }

  /// Stops accepting and removes the socket, unless the path now holds another socket.
  public func stop() {
    source?.cancel()
    source = nil
    var info = stat()
    if let bound, lstat(path, &info) == 0, bound.device == info.st_dev, bound.inode == info.st_ino {
      unlink(path)
    }
    bound = nil
  }

  /// Waits until no accepted connection is still being served, or the timeout passes.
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
        if errno == EMFILE || errno == ENFILE { usleep(100_000) }
        return
      }
      _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
      _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK)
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

  /// Serves one connection and closes it. The uid is checked before any byte is read.
  func serve(_ fd: Int32) {
    defer { close(fd) }
    guard let uid = credentials.uid(of: fd), let peer = peer(uid) else { return }
    var on: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    let deadline = Date().addingTimeInterval(ioTimeout)
    guard let header = receive(fd, ReaderFrame.headerBytes, until: deadline) else { return }
    let length = ReaderFrame.length(header)
    guard length <= requestLimit else {
      send(fd, ReaderFrame.failure(.frameTooLarge), until: writeDeadline())
      return
    }
    guard length > 0 else {
      send(fd, ReaderFrame.failure(.invalidRequest), until: writeDeadline())
      return
    }
    guard let body = receive(fd, length, until: deadline) else { return }
    let reply = handler.handle(body, peer: peer)
    send(
      fd, reply.count <= responseLimit ? reply : ReaderFrame.failure(.unavailable),
      until: writeDeadline())
  }

  private func writeDeadline() -> Date { Date().addingTimeInterval(ioTimeout) }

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

/// What the socket may be bound beside and over: the session bridge's rules.
enum ReaderSocketSafety {
  static func check(directory: stat, existing: stat?, owner: uid_t) throws {
    guard directory.st_mode & S_IFMT == S_IFDIR, directory.st_uid == owner,
      directory.st_mode & (S_IWGRP | S_IWOTH) == 0
    else { throw ReaderStartError.socketUnsafe }
    guard let existing else { return }
    guard existing.st_mode & S_IFMT == S_IFSOCK else { throw ReaderStartError.socketFailed }
    guard existing.st_uid == owner else { throw ReaderStartError.socketUnsafe }
  }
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

/// A socket timeout for `seconds`, never zero (which would mean no timeout).
private func interval(_ seconds: TimeInterval) -> timeval {
  let whole = Int(seconds)
  let micros = max(Int32((seconds - Double(whole)) * 1_000_000), whole == 0 ? 1 : 0)
  return timeval(tv_sec: whole, tv_usec: micros)
}

/// Reads exactly `count` bytes, or nil on end of file, an error or the deadline, which covers
/// the whole request.
private func receive(_ fd: Int32, _ count: Int, until deadline: Date) -> Data? {
  var data = Data(count: count)
  var offset = 0
  while offset < count {
    let left = deadline.timeIntervalSinceNow
    guard left > 0 else { return nil }
    var timeout = interval(left)
    _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    let read = data.withUnsafeMutableBytes { raw in
      // The buffer has `count` bytes, so its base address is not nil.
      recv(fd, raw.baseAddress! + offset, count - offset, 0)
    }
    if read < 0, errno == EINTR { continue }
    guard read > 0 else { return nil }
    offset += read
  }
  return data
}

/// Writes one frame without blocking, waiting with `poll`, until done, an error or the deadline.
private func send(_ fd: Int32, _ body: Data, until deadline: Date) {
  let frame = ReaderFrame.encode(body)
  guard fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) == 0 else { return }
  var offset = 0
  while offset < frame.count {
    guard deadline.timeIntervalSinceNow > 0 else { return }
    let sent = frame.withUnsafeBytes { raw in
      // The frame has at least its 4-byte header, so its base address is not nil.
      Darwin.send(fd, raw.baseAddress! + offset, frame.count - offset, 0)
    }
    if sent > 0 {
      offset += sent
    } else if sent < 0, errno == EINTR {
      continue
    } else if sent < 0, errno == EAGAIN || errno == EWOULDBLOCK {
      guard writable(fd, until: deadline) else { return }
    } else {
      return
    }
  }
}

/// Waits until `fd` can be written or the deadline passes. False means the deadline.
private func writable(_ fd: Int32, until deadline: Date) -> Bool {
  while true {
    let left = deadline.timeIntervalSinceNow
    guard left > 0 else { return false }
    var entry = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
    let result = poll(&entry, 1, Int32(min(left, 1) * 1000) + 1)
    if result > 0 { return true }
    if result < 0, errno != EINTR { return true }
  }
}
