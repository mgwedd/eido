import Darwin
import Foundation

// MARK: - The idempotency journal (#911)

/// Remembers the first outcome of every write the bridge runs for an idempotency key, on disk,
/// so a second request with the same key is answered from the journal and the write is never
/// run again.
///
/// The gate sends a key (its intent id, or `<id>:undo`) with each EventKit and Things write. A
/// write whose outcome the gate does not know (the bridge answered `timeout`, or the helper
/// died mid-write) can be sent again with the same key. The bridge claims the key before it
/// runs the write, and records the outcome when it finishes:
///
/// - No entry: the key is claimed (a new file, created exclusively and flushed) and the write
///   runs.
/// - An entry with an outcome: the stored answer is replayed and nothing runs.
/// - An entry with no outcome: the first request is still running, or the bridge stopped
///   before it finished, so what happened is unknown. The answer is `timeout`, the code the
///   gate already reads as "outcome unknown", and nothing runs. A helper restart lands here,
///   which is why the journal is on disk: a claim made before the restart still refuses.
/// - A claim that cannot be made (disk full, directory gone) answers `unavailable` and nothing
///   runs: a write the journal cannot cover does not happen.
///
/// One file per key, named by the SHA-256 of the key, mode 0600, in a directory only the
/// bridge's user can write. Entries older than `retention` are removed at start.
public final class IdempotencyJournal: @unchecked Sendable {
  public enum Claim: Equatable, Sendable {
    /// First request for the key: run the write, then call `complete`.
    case run
    /// The key already has an outcome: answer it, run nothing.
    case replay(Data)
    /// The key is claimed but has no outcome, or the claim cannot be made: answer the code,
    /// run nothing.
    case refuse(BridgeFailure)
  }

  /// The journal directory's name under its parent.
  public static let directoryName = "eido-idempotency"
  /// How long an entry stays. A retry of an unknown write happens within days; a year-old key
  /// is never sent again.
  public static let retention: TimeInterval = 30 * 86400

  private static let claimed = UInt8(ascii: "C")
  private static let done = UInt8(ascii: "D")
  private static let suffix = ".tmp"

  private let directoryFD: Int32
  private let lock = NSLock()

  private init(directoryFD: Int32) { self.directoryFD = directoryFD }
  deinit { close(directoryFD) }

  /// Opens (creating it if missing) `name` under `parent`, which must pass the same checks as
  /// the file helper's copy directory: a real directory owned by `owner`, no group or other
  /// write bit, on a local volume that honours ownership, every directory above it safe, no
  /// ACL entry for another principal. The journal directory itself must be owned by `owner`,
  /// mode 0700, with no such ACL entry. Anything else is `idempotencyJournalUnsafe`; a
  /// failure to make or read it is `idempotencyJournalFailed`.
  public static func open(
    parent: String, name: String = directoryName, owner: uid_t = geteuid(),
    now: Date = Date()
  ) throws -> IdempotencyJournal {
    let parentFD: Int32
    do {
      parentFD = try PinnedExecutable.openParent(parent, owner: owner)
    } catch BridgeStartError.fileHelperCopyUnsafe {
      throw BridgeStartError.idempotencyJournalUnsafe
    } catch {
      throw BridgeStartError.idempotencyJournalFailed
    }
    defer { close(parentFD) }
    var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard fcntl(parentFD, F_GETPATH, &buffer) == 0 else {
      throw BridgeStartError.idempotencyJournalFailed
    }
    guard PinnedExecutable.ancestorsAreSafe(String(cString: buffer), owner: owner) else {
      throw BridgeStartError.idempotencyJournalUnsafe
    }
    var created = false
    if mkdirat(parentFD, name, 0o700) == 0 {
      created = true
    } else if errno != EEXIST {
      throw BridgeStartError.idempotencyJournalFailed
    }
    let fd = openat(parentFD, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else {
      throw errno == ELOOP || errno == ENOTDIR
        ? BridgeStartError.idempotencyJournalUnsafe : BridgeStartError.idempotencyJournalFailed
    }
    var info = stat()
    // A directory this call made has the umask applied to its mode; set it exactly.
    guard !created || fchmod(fd, 0o700) == 0, fstat(fd, &info) == 0,
      info.st_uid == owner, info.st_mode & 0o7777 == 0o700,
      PinnedExecutable.aclIsSafe(acl_get_fd_np(fd, ACL_TYPE_EXTENDED), owner: owner)
    else {
      close(fd)
      throw BridgeStartError.idempotencyJournalUnsafe
    }
    let journal = IdempotencyJournal(directoryFD: fd)
    journal.prune(now: now)
    return journal
  }

  /// Claims `key`, or says what is already known about it. See the type's description.
  public func claim(_ key: String) -> Claim {
    lock.lock()
    defer { lock.unlock() }
    let name = Self.fileName(key)
    let fd = openat(
      directoryFD, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    if fd >= 0 {
      defer { close(fd) }
      guard Self.write(Data([Self.claimed]), to: fd), fsync(fd) == 0 else {
        _ = unlinkat(directoryFD, name, 0)
        return .refuse(.unavailable)
      }
      return .run
    }
    guard errno == EEXIST else { return .refuse(.unavailable) }
    // The key was seen. If what was stored cannot be read back, the outcome is unknown, and
    // the write still does not run.
    guard let stored = read(name), stored.first == Self.done else { return .refuse(.timeout) }
    return .replay(stored.dropFirst())
  }

  /// Records `response` as the outcome of `key`'s first write, replacing the claim. The new
  /// entry is written beside the old one and renamed over it, so a crash leaves either the
  /// claim or the whole outcome. A failure here leaves the claim, which still refuses a
  /// second run.
  public func complete(_ key: String, response: Data) {
    lock.lock()
    defer { lock.unlock() }
    let name = Self.fileName(key)
    let temporary = name + Self.suffix
    let fd = openat(
      directoryFD, temporary, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return }
    let written = Self.write(Data([Self.done]) + response, to: fd) && fsync(fd) == 0
    close(fd)
    guard written, renameat(directoryFD, temporary, directoryFD, name) == 0 else {
      _ = unlinkat(directoryFD, temporary, 0)
      return
    }
  }

  // MARK: Files

  static func fileName(_ key: String) -> String { sha256Hex(Data(key.utf8)) }

  private func read(_ name: String) -> Data? {
    let fd = openat(directoryFD, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
      info.st_size <= BridgeFrame.responseLimit + 1
    else { return nil }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 65_536)
    while true {
      let count = Darwin.read(fd, &buffer, buffer.count)
      if count < 0, errno == EINTR { continue }
      guard count >= 0 else { return nil }
      if count == 0 { return data }
      data.append(buffer, count: count)
    }
  }

  private static func write(_ bytes: Data, to fd: Int32) -> Bool {
    var offset = 0
    while offset < bytes.count {
      let sent = bytes.withUnsafeBytes {
        Darwin.write(fd, $0.baseAddress! + offset, bytes.count - offset)
      }
      if sent < 0, errno == EINTR { continue }
      guard sent > 0 else { return false }
      offset += sent
    }
    return true
  }

  /// Removes entries older than `retention` and any half-written file a crash left. Nothing
  /// else runs yet, so a `.tmp` file is never one in use.
  private func prune(now: Date) {
    let listing = fcntl(directoryFD, F_DUPFD_CLOEXEC, 0)
    guard listing >= 0, let dir = fdopendir(listing) else {
      if listing >= 0 { close(listing) }
      return
    }
    var names: [String] = []
    while let entry = readdir(dir) {
      let name = withUnsafeBytes(of: entry.pointee.d_name) { raw in
        // `d_name` is a fixed-size array, so its base address is not nil.
        String(cString: raw.bindMemory(to: CChar.self).baseAddress!)
      }
      if name != "." && name != ".." { names.append(name) }
    }
    closedir(dir)
    for name in names {
      var info = stat()
      guard fstatat(directoryFD, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { continue }
      let age = now.timeIntervalSince1970 - TimeInterval(info.st_mtimespec.tv_sec)
      if name.hasSuffix(Self.suffix) || age > Self.retention {
        _ = unlinkat(directoryFD, name, 0)
      }
    }
  }
}
