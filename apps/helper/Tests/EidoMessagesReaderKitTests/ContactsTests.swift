import Foundation
import XCTest

@testable import EidoMessagesReaderKit

/// Contacts held in memory. `answer` is what the owner presses when asked; without one the prompt
/// stays open until `press`.
final class FakeContacts: ContactsSource, @unchecked Sendable {
  private struct ReadFailed: Error {}
  private let lock = NSLock()
  private var state: ContactsAccess
  private let answer: ContactsAccess?
  private let failing: Bool
  private var saved: [ContactCard]
  private var prompt: (@Sendable () -> Void)?
  private var changed: (@Sendable () -> Void)?
  private var requestCount = 0
  private var readCount = 0

  init(
    _ state: ContactsAccess = .notAsked, answer: ContactsAccess? = nil, cards: [ContactCard] = [],
    failing: Bool = false
  ) {
    self.state = state
    self.answer = answer
    self.saved = cards
    self.failing = failing
  }

  var requests: Int { lock.withLock { requestCount } }
  var reads: Int { lock.withLock { readCount } }

  func access() -> ContactsAccess { lock.withLock { state } }

  func requestAccess(done: @escaping @Sendable () -> Void) {
    lock.withLock {
      requestCount += 1
      prompt = done
    }
    if let answer { press(answer) }
  }

  func press(_ answer: ContactsAccess) {
    let done: (@Sendable () -> Void)? = lock.withLock {
      state = answer
      return prompt
    }
    done?()
  }

  func cards() throws -> [ContactCard] {
    if failing { throw ReadFailed() }
    return lock.withLock {
      readCount += 1
      return saved
    }
  }

  func observeChanges(_ changed: @escaping @Sendable () -> Void) {
    lock.withLock { self.changed = changed }
  }

  func save(_ cards: [ContactCard]) {
    let notify: (@Sendable () -> Void)? = lock.withLock {
      saved = cards
      return changed
    }
    notify?()
  }

  /// A change whose notice never arrives.
  func saveQuietly(_ cards: [ContactCard]) { lock.withLock { saved = cards } }
}

func directory(_ contacts: FakeContacts) -> ContactsDirectory {
  ContactsDirectory(source: contacts, region: { "US" })
}

final class ContactNamesTests: XCTestCase {
  func card(_ name: String, _ phones: [String] = [], emails: [String] = []) -> ContactCard {
    ContactCard(name: name, phones: phones, emails: emails)
  }

  func savedName(_ phone: String, handle: String, callingCode: String?) -> String? {
    ContactNames(cards: [card("Sam", [phone])], callingCode: callingCode).name(for: handle)
  }

  func testANumberSavedWithAPlusMatchesOnlyItself() {
    XCTAssertEqual(savedName("+1 (555) 555-0101", handle: "+15555550101", callingCode: "49"), "Sam")
    XCTAssertEqual(
      savedName(
        "\u{202A}+1\u{00A0}555\u{2011}555\u{2011}0101\u{202C}", handle: "+15555550101",
        callingCode: nil), "Sam")
    XCTAssertNil(savedName("+1 555 555 0101", handle: "+15555550102", callingCode: "1"))
    XCTAssertNil(savedName("+1 555 555 0101", handle: "5555550101", callingCode: "1"))
    XCTAssertNil(savedName("+5555550101", handle: "+15555550101", callingCode: "1"))
  }

  func testANumberSavedWithoutACountryCodeMatchesOnlyInTheMacsCountry() {
    XCTAssertEqual(savedName("(555) 555-0101", handle: "+15555550101", callingCode: "1"), "Sam")
    XCTAssertEqual(savedName("1 555 555 0101", handle: "+15555550101", callingCode: "1"), "Sam")
    XCTAssertEqual(savedName("0155 5550101", handle: "+491555550101", callingCode: "49"), "Sam")
    XCTAssertEqual(savedName("0155 5550101", handle: "+3901555550101", callingCode: "39"), "Sam")
    XCTAssertNil(
      savedName("0555-555-0101", handle: "+15555550101", callingCode: "1"), "no trunk 0 in +1")
    XCTAssertNil(savedName("(555) 555-0101", handle: "+15555550101", callingCode: "49"))
    XCTAssertNil(savedName("(555) 555-0101", handle: "+15555550101", callingCode: nil))
    XCTAssertNil(savedName("555-0101", handle: "+15555550101", callingCode: "1"), "a bare suffix")
  }

  func testTwoNumbersWithoutACountryCodeMatchWhenEqual() {
    XCTAssertEqual(savedName("555 555 0101", handle: "5555550101", callingCode: nil), "Sam")
    XCTAssertEqual(savedName("555-0101", handle: "5550101", callingCode: "1"), "Sam")
    XCTAssertNil(savedName("55501", handle: "55501", callingCode: "1"), "a short code")
    XCTAssertNil(savedName("555010", handle: "+1555010", callingCode: "1"), "fewer than seven digits")
  }

  func testNumbersWithLettersOrAnExtensionMatchNothing() {
    XCTAssertNil(savedName("555 555 0101 x23", handle: "+1555555010123", callingCode: "1"))
    XCTAssertNil(savedName("555 555 0101,23", handle: "+15555550101", callingCode: "1"))
    XCTAssertNil(savedName("1-800-EXAMPLE", handle: "1800", callingCode: "1"))
    XCTAssertNil(savedName("+1 555 555 0101", handle: "EXAMPLE", callingCode: "1"))
  }

  func testAddressesMatchWithoutRegardToCase() {
    let names = ContactNames(
      cards: [card("Sam", emails: [" Sam@Example.org "])], callingCode: "1")
    XCTAssertEqual(names.name(for: "sam@example.org"), "Sam")
    XCTAssertEqual(names.name(for: "SAM@EXAMPLE.ORG"), "Sam")
    XCTAssertNil(names.name(for: "am@example.org"))
  }

  func testDifferentNamesOnOneNumberGiveNoneAndTheSameNameIsOne() {
    let shared = ContactNames(
      cards: [card("Sam", ["+15555550101"]), card("Alex", ["(555) 555-0101"])], callingCode: "1")
    XCTAssertNil(shared.name(for: "+15555550101"))
    let twice = ContactNames(
      cards: [card("Sam", ["+15555550101"]), card(" Sam\u{200B}", ["555-555-0101"])],
      callingCode: "1")
    XCTAssertEqual(twice.name(for: "+15555550101"), "Sam")
  }

  func testANameThatMayNotBeShownStillSharesItsNumber() {
    let refused = card("sam@example.org", ["+15555550101"], emails: ["sam@example.org"])
    let names = ContactNames(
      cards: [card("Alex", ["+15555550101"]), refused, card("", ["+15555550102"]),
        card("Kim", ["+15555550102"])], callingCode: "1")
    XCTAssertNil(names.name(for: "+15555550101"))
    XCTAssertNil(names.name(for: "sam@example.org"))
    XCTAssertEqual(names.name(for: "+15555550102"), "Kim", "a card without a name says nothing")
  }

  func testMatchesKeepTheAskedOrderAndHandleText() {
    let names = ContactNames(
      cards: [card("Sam", ["+15555550101"]), card("Alex", emails: ["alex@example.org"])],
      callingCode: "1")
    XCTAssertEqual(
      names.matches(["Alex@example.org", "+15555550109", "+15555550101", "Alex@example.org"]),
      [
        NamedHandle(handle: "Alex@example.org", name: "Alex"),
        NamedHandle(handle: "+15555550101", name: "Sam"),
      ])
  }

  func testNamesAreCleaned() {
    XCTAssertEqual(ContactNames.cleaned("  Sam\t\u{202E}Example\u{0000}\n Jr\u{2069} "), "Sam Example Jr")
    XCTAssertEqual(ContactNames.cleaned("Ünal 山田 2"), "Ünal 山田 2")
    XCTAssertEqual(ContactNames.cleaned(String(repeating: "é", count: 140))?.count, 100)
    for refused in [
      "", " \u{200B}\u{2066}", "sam@example.org", "Sam (sam@example.org)", "+1 555 555 0101",
      "Sam 555.555.0101", "Sam \u{FF15}\u{FF15}\u{FF15}\u{200B}5550101", "Sam\u{FF20}example.org",
    ] {
      XCTAssertNil(ContactNames.cleaned(refused), refused)
    }
  }

  func testACardIsNamedByThePersonThenTheNicknameThenTheOrganization() {
    XCTAssertEqual(
      ContactCard.name(given: "Sam", family: "Example", nickname: "S", organization: "Lorem"),
      "Sam Example")
    XCTAssertEqual(
      ContactCard.name(given: "", family: "Example", nickname: "S", organization: "Lorem"), "Example")
    XCTAssertEqual(
      ContactCard.name(given: "", family: "", nickname: "S", organization: "Lorem"), "S")
    XCTAssertEqual(
      ContactCard.name(given: "", family: "", nickname: "", organization: "Lorem"), "Lorem")
  }

  func testCallingCodes() {
    let expected = ["US": "1", "CA": "1", "de": "49", "GB": "44", "KZ": "7", "XK": "383", "HK": "852"]
    for (region, code) in expected {
      XCTAssertEqual(CallingCodes.code(for: region), code, region)
    }
    XCTAssertNil(CallingCodes.code(for: "001"))
    XCTAssertNil(CallingCodes.code(for: nil))
    for (region, code) in CallingCodes.byRegion {
      XCTAssertNotNil(region.range(of: "^[A-Z]{2}$", options: .regularExpression), region)
      XCTAssertNotNil(code.range(of: "^[1-9][0-9]{0,2}$", options: .regularExpression), code)
    }
  }
}

final class ContactsDirectoryTests: XCTestCase {
  let sam = ContactCard(name: "Sam", phones: ["555 555 0101"], emails: [])
  let alex = ContactCard(name: "Alex", phones: ["555 555 0101"], emails: [])
  let handle = "+15555550101"

  func testNamesUseTheMacsRegionAndAreEmptyWithoutAccess() throws {
    let (access, names) = try directory(FakeContacts(.granted, cards: [sam])).names(of: [handle])
    XCTAssertEqual(access, .granted)
    XCTAssertEqual(names, [NamedHandle(handle: handle, name: "Sam")])
    let abroad = ContactsDirectory(source: FakeContacts(.granted, cards: [sam]), region: { nil })
    XCTAssertEqual(try abroad.names(of: [handle]).1, [])
    let refused = FakeContacts(.denied, cards: [sam])
    XCTAssertEqual(try directory(refused).names(of: [handle]).0, .denied)
    XCTAssertEqual(refused.reads, 0)
    XCTAssertEqual(refused.requests, 0)
  }

  func testContactsAreReadOnceUntilTheyChange() throws {
    let contacts = FakeContacts(.granted, cards: [sam])
    let names = directory(contacts)
    _ = try names.names(of: [handle])
    _ = try names.names(of: [handle])
    XCTAssertEqual(contacts.reads, 1)
    contacts.save([alex])
    XCTAssertEqual(try names.names(of: [handle]).1.map(\.name), ["Alex"])
  }

  func testAMissedChangeIsSeenAfterAFewMinutes() throws {
    let contacts = FakeContacts(.granted, cards: [sam])
    let clock = TestClock()
    let names = ContactsDirectory(source: contacts, region: { "US" }, now: { clock.time })
    _ = try names.names(of: [handle])
    contacts.saveQuietly([alex])
    clock.advance(ContactsDirectory.keepSeconds - 1)
    XCTAssertEqual(try names.names(of: [handle]).1.map(\.name), ["Sam"])
    clock.advance(1)
    XCTAssertEqual(try names.names(of: [handle]).1.map(\.name), ["Alex"])
  }

  func testNamesAreForgottenWhenTheirTimeIsUpWithoutAnotherCall() throws {
    let contacts = FakeContacts(.granted, cards: [sam])
    let timer = TestTimer()
    // The clock stands still, so only the timer can end the keeping.
    let names = ContactsDirectory(
      source: contacts, region: { "US" }, now: { Date(timeIntervalSince1970: 0) },
      after: { timer.start($0, $1) })
    _ = try names.names(of: [handle])
    _ = try names.names(of: [handle])
    XCTAssertEqual(timer.started, [ContactsDirectory.keepSeconds])
    XCTAssertEqual(contacts.reads, 1)
    timer.fire()
    _ = try names.names(of: [handle])
    XCTAssertEqual(contacts.reads, 2)
  }

  func testAWaitingTimerDoesNotKeepTheDirectory() throws {
    let timer = TestTimer()
    var names: ContactsDirectory? = ContactsDirectory(
      source: FakeContacts(.granted, cards: [sam]), region: { "US" },
      after: { timer.start($0, $1) })
    _ = try names?.names(of: [handle])
    weak var left = names
    names = nil
    XCTAssertNil(left)
    timer.fire()
  }

  func testAskingAnswersWhatTheOwnerChose() {
    XCTAssertEqual(directory(FakeContacts(answer: .granted)).ask(within: 5), .granted)
    XCTAssertEqual(directory(FakeContacts(answer: .denied)).ask(within: 5), .denied)
  }

  func testAskingDoesNotPromptOnceTheOwnerHasAnswered() {
    for state in [ContactsAccess.granted, .denied] {
      let contacts = FakeContacts(state)
      XCTAssertEqual(directory(contacts).ask(within: 5), state)
      XCTAssertEqual(contacts.requests, 0)
    }
  }

  func testAnUnansweredPromptTimesOutAndIsNotRepeated() {
    let contacts = FakeContacts()
    let names = directory(contacts)
    XCTAssertEqual(names.ask(within: 0.05), .notAsked)
    XCTAssertEqual(names.ask(within: 0.05), .notAsked)
    XCTAssertEqual(contacts.requests, 1)
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { contacts.press(.granted) }
    XCTAssertEqual(names.ask(within: 5), .granted)
    XCTAssertEqual(contacts.requests, 1)
  }

  func testTheWaitForTheOwnerEndsWellBeforeTheGateGivesUp() {
    XCTAssertLessThanOrEqual(ContactsDirectory.askSeconds, 25)
  }
}

/// A clock the test moves.
private final class TestClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current = Date(timeIntervalSince1970: 0)
  var time: Date { lock.withLock { current } }
  func advance(_ seconds: TimeInterval) { lock.withLock { current.addTimeInterval(seconds) } }
}

/// A timer that ends when the test says so.
private final class TestTimer: @unchecked Sendable {
  private let lock = NSLock()
  private var waits: [TimeInterval] = []
  private var work: [@Sendable () -> Void] = []
  var started: [TimeInterval] { lock.withLock { waits } }
  func start(_ seconds: TimeInterval, _ then: @escaping @Sendable () -> Void) {
    lock.withLock {
      waits.append(seconds)
      work.append(then)
    }
  }
  func fire() {
    let due: [@Sendable () -> Void] = lock.withLock {
      let due = work
      work = []
      return due
    }
    for then in due { then() }
  }
}
