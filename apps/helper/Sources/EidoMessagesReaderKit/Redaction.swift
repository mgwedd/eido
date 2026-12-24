import Foundation

/// One-time-code detection (ADR 0017, decision 4). A body that matches is never returned; the
/// message comes back as `{ kind: "redacted", reason: "verification-code" }`. The test errs on the
/// side of dropping: a body with a keyword and any standalone 4 to 8 digit number is dropped, even
/// when the number is a year.
///
/// The same rule exists in TypeScript; `fixtures/messages/one-time-codes.json` holds both to it.
/// Both write it with regular expressions that ICU and JavaScript's `u` flag read alike.
///
/// Fold the body first: NFKD, lower case, remove U+0300 to U+036F and U+20D0 to U+20FF (accents and
/// keycaps), format characters and default-ignorable characters, NFC, then write every decimal
/// digit of any script as 0. A "word character" below is a Latin, Greek or Cyrillic letter or a
/// number, so a code may touch Chinese, Japanese or Korean text. The body holds a code when:
///
/// 1. it has a sender form that needs no keyword: `G-123456`, `FB-12345`, or `@site #code`;
/// 2. it has a keyword and, anywhere, 4 to 8 digits together, 5 to 8 digits split by single
///    dashes, dots or short spaces, 4 to 8 digits split one by one, or 4 to 8 spelled English digits;
/// 3. it has a sign-in phrase and, anywhere, 5 to 8 digits, together or split;
/// 4. within 80 UTF-16 units of a keyword, it has 4 to 10 characters that mix Latin letters and
///    digits, with at most one hyphen inside. A number with a unit ("10am", "30min"), a time like
///    "19h30" and a number hyphened to a word ("24-hour") do not count;
/// 5. it has a link with a long random part (a UUID, 16 letters and digits together, 20 characters
///    of a token alphabet with 8 letters and digits together, or a `token=` style value of 16) and
///    either the link has a sign-in word or the body has a sign-in phrase or a password keyword.
public enum OneTimeCode {
  // MARK: The patterns, matched against the folded body

  private static let wordCharacter = #"[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]"#

  /// Words for a secret the reader is told to type. These also mark a link as a sign-in link.
  private static let passwordWords = [
    "verif", "passcode", "password", "authenticat", #"one[- ]time"#,
    // German
    "bestatigungs?(?:code|link)", "kennwort", "passwort", "einmalig",
    // French
    "mot de passe", "usage unique",
    // Spanish, Portuguese, Italian
    "contrasena", "un solo uso", #"\bsenha\b"#, "uso unico", "monouso",
    // Dutch, Swedish
    "wachtwoord", "eenmalig", "losenord", "engangs",
    // Polish, Turkish
    "has[lł]o", "jednorazow", "weryfik", #"\bsifre"#, #"\bparola"#, "dogrula", "tek kullan[iı]ml[iı]k",
    // Russian
    "парол", "одноразов", "подтвержден", "верифик",
    // Japanese, Chinese, Korean
    "認証", "認證", "认证", "パスワード", "ワンタイム", "暗証番号", "確認番号", "验证", "驗證", "校验码",
    "校驗碼", "动态码", "動態碼", "密码", "密碼", "口令", "确认码", "確認碼", "인증", "비밀번호", "패스워드",
    "확인번호",
  ]

  /// Words that mean a code but also have everyday meanings, so they do not mark a link.
  private static let codeWords = [
    "code", #"\botp\b"#, #"\bpin\b"#, #"\b2fa\b"#, "bestatigung", #"\b(?:m|sms|push|photo|chip)?-?tan\b"#,
    "codigo", #"\bclave\b"#, "codice", #"kod(?:en|et|em|u|un|unuz|unu)?\b"#, #"код(?:а|у|ом|е|ы)?\b"#,
    "コード", "코드",
  ]

  /// Phrases for signing in.
  private static let signInPhrases = [
    #"\blog(?:ging)?[- ]?in(?:to)?\b"#, #"\bsign(?:ing)?[- ]?in(?:to)?\b"#, "magic link", "anmeld",
    "einlogg", "se connecter", "connexion", "inici(?:ar|a|e) sesion", "inici(?:ar|a|e) sessao",
    #"\baccedi\b"#, "inlogg", "logga in", "zalogu", "logowani", #"\bgiris yap"#, "войти", "вход",
    "ログイン", "登录", "登錄", "登入", "로그인",
  ]

  /// Words in a link that say it signs someone in or resets a password.
  private static let linkWords =
    #"login|\blog[-_]in\b|\bsign[-_]?in\b|auth(?!or[^i])|\bsso\b|\bmagic|verif|reset|recover|passw|token|\botp\b|\bsession\b|activat|confirm"#

  private static let senderForms = [
    #"\b(?:g-\d{6}|fb-\d{5,8})\b"#,
    #"@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,5} #(?=[a-z]{0,11}\d)[a-z0-9]{4,12}\b"#,
  ]

  /// What may split the digits of one code.
  private static let split = #"(?: ?[-\u2010-\u2015\u2212._·•] ?|\p{Zs}{1,3})"#

  private static let digitsTogether = #"\b\d{4,8}\b"#
  private static let longDigitsTogether = #"\b\d{5,8}\b"#
  private static let digitsSplit = #"\b\d(?:\#(split)?\d){4,7}\b"#
  private static let digitsOneByOne = #"\b\d(?:\#(split)\d){3,7}\b"#

  private static let spelledDigit = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)"
  private static let digitsSpelled = #"\b\#(spelledDigit)(?:[ ,.-]{1,3}\#(spelledDigit)){3,7}\b"#

  private static let unit =
    #"(?:am|pm|a|p|st|nd|rd|th|s|m|h|d|hrs?|mins?|secs?|km|kg|g|mg|ml|l|cm|mm|mi|ft|lbs?|oz|[kmgt]b|k|x|mph|kmh|usd|eur|gbp|euros?|uhr)\b"#
  private static let mixed = [
    #"\b(?!\d{1,4}\#(unit))(?!\d{1,2}h\d{2}\b)(?=[a-z]{0,9}\d)(?=\d{0,9}[a-z])[a-z0-9]{4,10}\b"#,
    #"\b(?<![a-z0-9]-)(?!\d{1,3}-[a-z]{1,5}\b)(?!\d{1,4}-\d{1,4}\#(unit))(?=[a-z-]{0,10}\d)(?=[\d-]{0,10}[a-z])[a-z0-9]{2,5}-[a-z0-9]{2,5}\b(?!-[a-z0-9])"#,
  ]

  private static let link =
    #"(?:https?://|\bwww\.|\b[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,5}/)[^\s<>]{1,2000}"#
  private static let randomPart = [
    #"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"#,
    #"(?=[a-z]{0,40}\d)(?=\d{0,40}[a-z])[a-z0-9]{16}"#,
    #"(?<![a-z0-9_-])(?=[a-z0-9_-]{20})[a-z0-9_-]{0,200}(?=[a-z]{0,7}\d)(?=\d{0,7}[a-z])[a-z0-9]{8}"#,
    #"(?:token|code|key|otp|ticket)=[a-z0-9._~%-]{16}"#,
  ]

  /// How far, in UTF-16 units, a mixed code may be from a keyword.
  private static let reach = 80

  // MARK: The rule

  private static let sender = expression(senderForms)
  private static let keyword = expression(passwordWords + codeWords)
  private static let number = expression([digitsTogether, digitsSplit, digitsOneByOne, digitsSpelled])
  private static let signIn = expression(signInPhrases)
  private static let longNumber = expression([longDigitsTogether, digitsSplit])
  private static let mixedCode = expression(mixed)
  private static let links = expression([link])
  private static let random = expression(randomPart)
  private static let signInLink = expression([linkWords])
  private static let signInBody = expression(signInPhrases + passwordWords)

  public static func contains(_ text: String) -> Bool {
    let body = folded(text)
    if matches(sender, body) { return true }
    let keywords = ranges(keyword, body)
    if !keywords.isEmpty {
      if matches(number, body) || near(ranges(mixedCode, body), keywords) { return true }
    }
    if matches(signIn, body), matches(longNumber, body) { return true }
    return ranges(links, body).contains { range in
      let link = (body as NSString).substring(with: range)
      return matches(random, link) && (matches(signInLink, link) || matches(signInBody, body))
    }
  }

  private static let ignored = expression([
    #"[\u0300-\u036f\u20d0-\u20ff\p{Cf}\p{Default_Ignorable_Code_Point}]"#
  ])
  private static let digit = expression([#"\p{Nd}"#])

  static func folded(_ text: String) -> String {
    let bare = replaced(ignored, in: text.decomposedStringWithCompatibilityMapping.lowercased(), by: "")
    return replaced(digit, in: bare.precomposedStringWithCanonicalMapping, by: "0")
  }

  /// Whether any code starts or ends within `reach` of a keyword. Both lists are in body order.
  private static func near(_ codes: [NSRange], _ keywords: [NSRange]) -> Bool {
    var index = 0
    for code in codes {
      while index < keywords.count, NSMaxRange(keywords[index]) + reach < code.location { index += 1 }
      guard index < keywords.count else { return false }
      if keywords[index].location <= NSMaxRange(code) + reach { return true }
    }
    return false
  }

  /// The alternatives as one expression. `\b` stands for "not between two word characters": ICU and
  /// JavaScript disagree on their own `\b`, and neither lets a code touch Chinese text.
  private static func expression(_ alternatives: [String]) -> NSRegularExpression {
    let edge = "(?:(?<!\(wordCharacter))|(?!\(wordCharacter)))"
    let pattern = alternatives.joined(separator: "|").replacingOccurrences(of: #"\b"#, with: edge)
    return try! NSRegularExpression(pattern: pattern, options: [])
  }

  private static func matches(_ expression: NSRegularExpression, _ text: String) -> Bool {
    expression.firstMatch(in: text, range: whole(text)) != nil
  }

  private static func ranges(_ expression: NSRegularExpression, _ text: String) -> [NSRange] {
    expression.matches(in: text, range: whole(text)).map(\.range)
  }

  private static func replaced(_ expression: NSRegularExpression, in text: String, by template: String)
    -> String
  {
    expression.stringByReplacingMatches(in: text, range: whole(text), withTemplate: template)
  }

  private static func whole(_ text: String) -> NSRange { NSRange(text.startIndex..., in: text) }
}
