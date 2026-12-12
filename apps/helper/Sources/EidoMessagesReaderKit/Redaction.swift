import Foundation

/// One-time-code detection (ADR 0017, decision 4). A body that matches is never returned; the
/// message comes back as `{ kind: "redacted", reason: "verification-code" }`. The test errs on
/// the side of dropping: a body with a keyword and any standalone 4 to 8 digit number is dropped,
/// even when the number is a year.
public enum OneTimeCode {
  /// Verification keywords in English, German and French, matched against the body folded to
  /// lower case without accents. Short words that hide inside others (pin, otp, tan) must stand
  /// alone.
  private static let keyword = try! NSRegularExpression(
    pattern: [
      // English
      "code", "verif", "passcode", #"\botp\b"#, #"\bpin\b"#, #"one[- ]time"#,
      // German (Bestätigungscode, Sicherheitscode and Verifizierung are covered above)
      "bestatigung", "kennwort", "einmalig", #"\btan\b"#,
      // French (code de sécurité and vérification are covered above)
      "mot de passe", "usage unique",
    ].joined(separator: "|"), options: [])

  /// A 4 to 8 digit run with no letter or digit on either side.
  private static let digits = try! NSRegularExpression(
    pattern: #"(?<![\p{L}\p{N}])\p{Nd}{4,8}(?![\p{L}\p{N}])"#, options: [])

  /// Google's `G-123456` form, which needs no keyword.
  private static let googleForm = try! NSRegularExpression(
    pattern: #"(?<![\p{L}\p{N}])G-\d{6}(?![\p{L}\p{N}])"#, options: [])

  public static func contains(_ text: String) -> Bool {
    if matches(googleForm, text) { return true }
    let folded = text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    return matches(keyword, folded) && matches(digits, text)
  }

  private static func matches(_ expression: NSRegularExpression, _ text: String) -> Bool {
    expression.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
  }
}
