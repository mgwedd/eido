import Foundation

/// What the reader takes from one contact card.
public struct ContactCard: Equatable, Sendable {
  public var name: String
  public var phones: [String]
  public var emails: [String]

  public init(name: String, phones: [String], emails: [String]) {
    self.name = name
    self.phones = phones
    self.emails = emails
  }

  /// The name to show for a card: the person's name, else the nickname, else the organization.
  static func name(given: String, family: String, nickname: String, organization: String) -> String {
    let person = [given, family].filter { !$0.isEmpty }.joined(separator: " ")
    return [person, nickname, organization].first { !$0.isEmpty } ?? ""
  }
}

/// One entry of `messages-reader-names`.
public struct NamedHandle: Equatable, Encodable, Sendable {
  public var handle: String
  public var name: String
}

/// Finds the one contact name a Messages handle belongs to. It gives no name rather than a doubtful
/// one: a wrong name beside a number could send a text to the wrong person.
public struct ContactNames: Sendable {
  /// A shorter number is a short code or an extension, never one person's phone.
  static let fewestDigits = 7

  /// The names saved for each phone number or address, by `key`. Nil stands for a name that may not
  /// be shown: its number is shared all the same.
  private var names: [String: Set<String?>] = [:]

  /// `callingCode` is the Mac's own country calling code ("1", "49"), or nil when it is not known.
  /// A number saved without a country code then matches only a handle without one.
  public init(cards: [ContactCard], callingCode: String?) {
    for card in cards {
      guard !card.name.isEmpty else { continue }
      let name = Self.cleaned(card.name)
      for email in card.emails {
        if let key = Self.emailKey(email) { names[key, default: []].insert(name) }
      }
      for phone in card.phones {
        guard let phone = PhoneNumber(phone) else { continue }
        for key in phone.savedKeys(callingCode: callingCode) {
          names[key, default: []].insert(name)
        }
      }
    }
  }

  /// The name of each handle that exactly one name matches, in the order asked, each once.
  public func matches(_ handles: [String]) -> [NamedHandle] {
    var seen = Set<String>()
    return handles.compactMap { handle in
      guard seen.insert(handle).inserted, let name = name(for: handle) else { return nil }
      return NamedHandle(handle: handle, name: name)
    }
  }

  func name(for handle: String) -> String? {
    guard let key = Self.emailKey(handle) ?? PhoneNumber(handle)?.key, let found = names[key],
      found.count == 1, let name = found.first
    else { return nil }
    return name
  }

  private static func emailKey(_ value: String) -> String? {
    guard value.contains("@") else { return nil }
    return value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  // MARK: Name cleaning

  static let longestName = 100

  /// An address, or a number of seven digits or more, split or not: a name that holds one could
  /// pass for another recipient.
  private static let addressOrNumber = try! NSRegularExpression(
    pattern: #"\S@\S|\p{Nd}(?:[^\p{L}\p{Nd}]{0,3}\p{Nd}){6,}"#, options: [])

  /// A contact name made safe to show beside a number: control, invisible and direction characters
  /// removed, white space collapsed, at most 100 characters. Nil when nothing is left or when it
  /// holds an address or a phone number.
  static func cleaned(_ name: String) -> String? {
    var kept = String.UnicodeScalarView()
    for scalar in name.unicodeScalars {
      if scalar.properties.isWhitespace {
        kept.append(" ")
      } else if !isInvisible(scalar) {
        kept.append(scalar)
      }
    }
    let plain = String(kept).split(separator: " ").joined(separator: " ")
    let folded = plain.precomposedStringWithCompatibilityMapping
    let whole = NSRange(folded.startIndex..., in: folded)
    guard !plain.isEmpty, addressOrNumber.firstMatch(in: folded, range: whole) == nil else {
      return nil
    }
    return clipped(plain, to: longestName).trimmingCharacters(in: .whitespaces)
  }

  private static func isInvisible(_ scalar: Unicode.Scalar) -> Bool {
    if scalar.properties.isDefaultIgnorableCodePoint { return true }
    switch scalar.properties.generalCategory {
    case .control, .format, .surrogate, .privateUse, .unassigned: return true
    default: return false
    }
  }
}

/// A phone number as its digits and whether it carries a country code.
struct PhoneNumber: Equatable {
  let digits: String
  let international: Bool

  /// Nil for anything but digits, an optional leading `+` and the usual separators: a short code, a
  /// sender name, a number with letters or an extension is no person's phone.
  init?(_ text: String) {
    var digits = ""
    var international = false
    for scalar in text.precomposedStringWithCompatibilityMapping.unicodeScalars {
      if scalar.properties.generalCategory == .decimalNumber,
        let value = scalar.properties.numericValue
      {
        digits += String(Int(value))
      } else if scalar == "+", digits.isEmpty, !international {
        international = true
      } else if !Self.separates(scalar) {
        return nil
      }
    }
    guard digits.count >= ContactNames.fewestDigits else { return nil }
    self.digits = digits
    self.international = international
  }

  private static func separates(_ scalar: Unicode.Scalar) -> Bool {
    if scalar.properties.isWhitespace || scalar.properties.isDefaultIgnorableCodePoint { return true }
    switch scalar.properties.generalCategory {
    case .format, .dashPunctuation: return true
    default: return "().-/\u{00B7}\u{2212}".unicodeScalars.contains(scalar)
    }
  }

  /// How a handle with this number is looked up.
  var key: String { international ? "+" + digits : digits }

  /// Every handle this number, as saved in Contacts, stands for. With a `+` only itself. Without
  /// one, the same digits without a country code, and the number in the Mac's own country, less a
  /// leading trunk 0. The +1 countries have no trunk 0: the prefix people write there is the 1
  /// itself, and a number with a leading 0 is a foreign one.
  func savedKeys(callingCode: String?) -> Set<String> {
    guard !international, let callingCode else { return [key] }
    var keys: Set<String> = [key, "+\(callingCode)\(digits)"]
    if callingCode == "1" {
      if digits.count == 11, digits.hasPrefix("1") { keys.insert("+" + digits) }
    } else if digits.hasPrefix("0") {
      keys.insert("+\(callingCode)\(digits.dropFirst())")
    }
    return keys
  }
}
