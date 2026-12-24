import Foundation

/// The reader's own Contacts permission, as the wire names it.
public enum ContactsAccess: String, Encodable, Sendable {
  case granted
  case denied
  case notAsked = "not_asked"
}

/// Where contact cards come from: Contacts on the Mac, a fake in tests.
public protocol ContactsSource: Sendable {
  /// The permission as it is now. Never prompts.
  func access() -> ContactsAccess
  /// Makes macOS ask the owner, and calls `done` once the owner has answered.
  func requestAccess(done: @escaping @Sendable () -> Void)
  func cards() throws -> [ContactCard]
  /// Calls `changed` whenever Contacts changed.
  func observeChanges(_ changed: @escaping @Sendable () -> Void)
}

/// Answers `names` and `ask_contacts`. The names are read once and kept until Contacts changes or a
/// few minutes pass, since a change notice can be missed while the Mac sleeps. They are then
/// forgotten, asked for again or not.
public final class ContactsDirectory: @unchecked Sendable {
  /// How long `ask` waits for the owner: the gate gives a call 30 seconds.
  public static let askSeconds: TimeInterval = 20
  static let keepSeconds: TimeInterval = 300

  private let source: ContactsSource
  private let region: @Sendable () -> String?
  private let now: @Sendable () -> Date
  private let after: @Sendable (TimeInterval, @escaping @Sendable () -> Void) -> Void
  /// Guards every variable below. No call to `source` is made while it is held.
  private let state = NSCondition()
  private var kept: (names: ContactNames, until: Date)?
  /// Counts the changes, so names read before a change are not kept after it.
  private var changes = 0
  private var asking = false

  public init(
    source: ContactsSource,
    region: @escaping @Sendable () -> String? = { Locale.current.region?.identifier },
    now: @escaping @Sendable () -> Date = { Date() },
    // By the wall clock, which goes on while the Mac sleeps.
    after: @escaping @Sendable (TimeInterval, @escaping @Sendable () -> Void) -> Void = {
      seconds, work in
      DispatchQueue.global().asyncAfter(wallDeadline: .now() + seconds) { work() }
    }
  ) {
    self.source = source
    self.region = region
    self.now = now
    self.after = after
    source.observeChanges { [weak self] in self?.forget() }
  }

  public func access() -> ContactsAccess { source.access() }

  /// The permission, and the names of the handles that have one: none unless it is granted.
  public func names(of handles: [String]) throws -> (ContactsAccess, [NamedHandle]) {
    let access = source.access()
    guard access == .granted else {
      forget()
      return (access, [])
    }
    return (access, try names().matches(handles))
  }

  /// Asks for access when the owner was never asked, and answers the permission afterwards:
  /// `not_asked` when the owner has not answered in time. A prompt still open is not repeated.
  public func ask(within seconds: TimeInterval = askSeconds) -> ContactsAccess {
    guard source.access() == .notAsked else { return source.access() }
    state.lock()
    let first = !asking
    asking = true
    state.unlock()
    if first {
      source.requestAccess { [weak self] in self?.answered() }
    }
    let deadline = Date().addingTimeInterval(seconds)
    state.lock()
    while asking {
      guard state.wait(until: deadline) else { break }
    }
    state.unlock()
    return source.access()
  }

  private func answered() {
    state.lock()
    asking = false
    state.broadcast()
    state.unlock()
  }

  private func forget() {
    state.lock()
    kept = nil
    changes += 1
    state.unlock()
  }

  private func names() throws -> ContactNames {
    state.lock()
    let current = kept
    let before = changes
    state.unlock()
    let time = now()
    if let current, time < current.until { return current.names }
    let names = ContactNames(
      cards: try source.cards(), callingCode: CallingCodes.code(for: region()))
    state.lock()
    let keeps = changes == before
    if keeps { kept = (names, time.addingTimeInterval(Self.keepSeconds)) }
    state.unlock()
    if keeps { after(Self.keepSeconds) { [weak self] in self?.expire() } }
    return names
  }

  /// Drops what is kept, which may be a newer copy than the one whose time is up: that costs one
  /// more read of Contacts, and no copy outlives its own time.
  private func expire() {
    state.lock()
    kept = nil
    state.unlock()
  }
}
