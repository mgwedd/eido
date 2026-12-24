import Foundation

/// One-time code and password detection (ADR 0017, decision 4). A body that matches is never
/// returned; the message comes back as `{ kind: "redacted", reason: "verification-code" }`. The
/// test errs on the side of dropping: a body with a keyword and any standalone 4 to 8 digit number
/// is dropped, even when the number is a year.
///
/// The same rule exists in TypeScript; `fixtures/messages/one-time-codes.json` holds both to it.
/// Both write it with regular expressions that ICU and JavaScript's `u` flag read alike.
///
/// Fold the body first: NFKD, remove U+0300 to U+036F and U+20D0 to U+20FF (accents and keycaps),
/// format characters and default-ignorable characters, NFC, write every decimal digit of any script
/// as 0, then lower case. A "word character" below is a Latin, Greek or Cyrillic letter or a
/// number, so a code may touch Chinese, Japanese or Korean text. The body holds a code when:
///
/// 1. it has a sender form that needs no keyword: `G-123456`, `FB-12345`, or `@site #code`;
/// 2. it has a keyword and, anywhere, 4 to 8 digits together, 5 to 8 digits split by single
///    dashes, dots or short spaces, 4 to 8 digits split one by one or in brackets, two groups of
///    three split by a slash, comma, colon, bar or line break, or 4 to 8 spelled English digits;
/// 3. right after a keyword and "is", ":" or "=", it has 4 to 8 digits split in any way, or
///    (before the lower case) 5 to 8 capital letters or groups of capitals split by hyphens;
/// 4. it has a sign-in phrase and, anywhere, 5 to 8 digits, together or split, or 4 digits after
///    "use" or "enter" or before "to log in";
/// 5. it says "do not share" within 80 UTF-16 units of a number as in 2;
/// 6. within 80 UTF-16 units of a keyword, it has 4 to 16 characters that mix Latin letters and
///    digits, or two to four groups of them. A number with a unit ("10am", "30min"), a time like
///    "19h30" and a number hyphened to a word ("24-hour") do not count;
/// 7. it tells a password: "password", then "is", ":" or "=", then anything but a common word such
///    as "wrong" or "the";
/// 8. it has a link with a long random part (a UUID, 16 letters and digits together, 20 characters
///    of a token alphabet with 8 letters and digits together, 20 letters, 8 characters of mixed
///    case, or a `token=` style value of 16) and either the link has a sign-in word or the body has
///    a sign-in phrase or a password keyword.
///
/// A code sent alone in a text of its own ("482913") is not caught: it reads like any other number.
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
    // Vietnamese
    #"\bmat khau\b"#,
    // Russian
    "парол", "одноразов", "подтвержден", "верифик",
    // Japanese, Chinese, Korean
    "認証", "認證", "认证", "パスワード", "ワンタイム", "暗証番号", "確認番号", "验证", "驗證", "校验码",
    "校驗碼", "动态码", "動態碼", "密码", "密碼", "口令", "确认码", "確認碼", "인증", "비밀번호", "패스워드",
    "확인번호",
  ]

  /// Words that mean a code but also have everyday meanings, so they do not mark a link.
  private static let codeWords = [
    "code", #"\botp\b"#, #"\bpin\b"#, #"\b0fa\b"#, "bestatigung", #"\b(?:m|sms|push|photo|chip)?-?tan\b"#,
    "codigo", #"\bclave\b"#, "codice",
    #"kod(?:e|en|er|et|em|u|un|unuz|unu|a|as|s|ja|jat|od|ot)?\b"#, #"kood(?:i|\b)"#,
    #"\bcod(?:ul|i)\b"#,
    // "cod" is also a fish, so on its own it has to read like a label.
    #"\bcod(?=\p{Zs}?[=:]|\p{Zs}(?:de|pin|sms|unic|secret|\d))"#,
    #"\bma xac (?:nhan|minh|thuc)\b"#,
    #"\btoken\b"#, #"\bauthori[sz]ation (?:number|no|nr)\b"#, "κωδικ", #"код(?:а|у|ом|е|ы|ът)?\b"#,
    // Hebrew and Arabic join "the", "in" and "your" to the word; longer words are others.
    #"(?<!\p{L})[הובלמשכ]{0,3}קוד(?:ך|כם)?(?!\p{L})"#,
    #"رمز(?!ي)"#,
    #"(?<!\p{L})(?:ال)?كود(?!\p{L})"#,
    #"कोड(?![\p{L}\p{M}])"#, "รหัส", "コード", "코드",
  ]

  /// Asking to keep something to oneself: a number beside it is a code, whatever it is called.
  private static let keepPhrases = [#"\b(?:do not|don[\u0027\u2019]?t|never) share\b"#]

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
  private static let split =
    #"(?:\p{Zs}{0,3}[\-\u2010-\u2015\u2212]\p{Zs}{0,3}| ?[._·•] ?|\p{Zs}{1,3})"#
  private static let lineBreak = #"\p{Zs}{0,3}[\r\n]{1,2}\p{Zs}{0,3}"#

  private static let digitsTogether = #"\b\d{4,8}\b"#
  private static let longDigitsTogether = #"\b\d{5,8}\b"#
  private static let digitsSplit = #"\b\d(?:\#(split)?\d){4,7}\b"#
  private static let digitsOneByOne = #"\b\d(?:\#(split)\d){3,7}\b"#

  /// Splits that dates, times, prices and scores also have. Only two threes that are no amount, or
  /// single digits that are all split the same way, count.
  private static let rareSplits = [
    #"(?<!\p{Sc} ?)(?<!\d[.,:/|])\b\d{3}(?: ?[/|] ?|[,:]|\#(lineBreak))\d{3}\b(?! ?\p{Sc})(?![.,:/|]\d)"#,
    #"\b\d(?:(?: ?/ ?\d){3,7}|(?: ?\| ?\d){3,7}|(?:,\d){3,7}|(?::\d){3,7}|(?:\#(lineBreak)\d){3,7})\b"#,
    #"[(\[](?=\d(?:[^\d\r\n]{0,3}\d){3})\d{1,4}(?:[)\]] ?[(\[]\d{1,4}){1,7}[)\]]"#,
  ]

  private static let spelledDigit = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)"
  private static let digitsSpelled = #"\b\#(spelledDigit)(?:[ ,.-]{1,3}\#(spelledDigit)){3,7}\b"#

  private static let unit =
    #"(?:am|pm|a|p|st|nd|rd|th|s|m|h|d|hrs?|mins?|secs?|km|kg|g|mg|ml|l|cm|mm|mi|ft|lbs?|oz|[kmgt]b|k|x|mph|kmh|usd|eur|gbp|euros?|uhr)\b"#
  /// The last form is a longer code in groups of four or five.
  private static let mixed = [
    #"\b(?!\d{1,4}\#(unit))(?!\d{1,2}h\d{2}\b)(?=[a-z]{0,15}\d)(?=\d{0,15}[a-z])[a-z0-9]{4,16}\b"#,
    #"\b(?<![a-z0-9]-)(?!\d{1,3}-[a-z]{1,5}\b)(?!\d{1,4}-\d{1,4}\#(unit))(?=[a-z\-]{0,10}\d)(?=[\d\-]{0,10}[a-z])[a-z0-9]{2,5}-[a-z0-9]{2,5}\b(?!-[a-z0-9])"#,
    #"\b(?=[a-z\-]{0,20}\d)(?=[\d\-]{0,20}[a-z])[a-z0-9]{4,5}(?:-[a-z0-9]{4,5}){1,3}\b(?!-[a-z0-9])"#,
  ]

  /// What stands between the name of a code and the code: "is", ":" or "=", and quotes.
  private static let saysIt =
    #"[)\]\u0022\u0027\u2019\u201d]?\p{Zs}{0,2}(?:\b(?:is|ist|lautet|est|es|e|este|er|ar|jest|to)\b|(?<!\d)[=:])[\p{Zs}\r\n:=(\[\u0022\u0027\u2018\u201c\u201e*]{0,4}"#
  private static let anyKeyword = (passwordWords + codeWords).joined(separator: "|")
  /// 4 to 8 digits right after "code is" or "code:", however they are split.
  private static let saidDigits =
    #"(?:\#(anyKeyword))\p{L}{0,3}\#(saysIt)\d(?:[^\p{L}\p{N}]{0,3}\d){3,7}(?![^\p{L}\p{N}]?\d)"#
  /// With a sign-in phrase, four digits count only when the text says to type them.
  private static let typedDigits =
    #"\b(?:use|enter|type|usa|utiliza|utilisez|saisissez|verwende)(?: code)?:? \d{4}\b|\b\d{4} to (?:log|sign)\b"#

  /// A code of capitals only, read before the text is put in lower case. "Your code is GREAT" goes
  /// too: few texts say that, and nothing tells it from a code. "CODE IS" is left out, since a
  /// whole text in capitals is more often shouting, and so is a dress code.
  private static let capitals =
    #"(?:[A-Z]{5,8}|[A-Z]{2,5}(?:-[A-Z]{2,5}){1,4})(?!-?[A-Za-z0-9])"#
  private static let capitalCode = [
    #"(?<![Dd][Rr][Ee][Ss][Ss] )(?:[Cc]od(?:e|ice|igo|ul|i)|[Kk]od(?:e|en|et)?|[Tt]oken|CODE|OTP|PIN|TOKEN)(?: (?:is|ist|lautet|est|es|e|este|er|ar)\b|\p{Zs}?[=:])[\p{Zs}\r\n:\u0022\u0027\u2018\u201c\u201e]{0,4}\#(capitals)"#,
    #"(?<![A-Za-z0-9\-])\#(capitals) is your [^.!?\r\n]{0,40}\bcode\b"#,
  ]

  private static let anyPasswordName = passwordNames.joined(separator: "|")
  private static let passwordNames = [
    "pass(?:words?|codes?|phrase|wort|ord)",
    "kennwort",
    "contrasena",
    "mot de passe",
    #"\bsenha"#,
    "wachtwoord",
    "losenord",
    "has[lł]o",
    #"\bparola"#,
    #"\bsifre\p{L}{0,3}"#,
    #"\bmat khau\b"#,
    "пароль",
    "パスワード|密码|密碼|비밀번호",
  ]
  /// What people say about a password without telling it.
  private static let noPassword = noPasswordWords.joined(separator: "|")
  private static let noPasswordWords = [
    "wrong|incorrect|invalid|expire[ds]?|expiring|required|needed|missing|gone|empty|unknown",
    "correct|right|fine|ok|okay|good|bad|weak|strong|long|short|hard|easy|safe|secure|secret|hidden",
    "same|different|new|old|changed|changing|reset|saved|stored|written|set|sent|attached|shared",
    "working|broken|stuck|case[- ]sensitive|the|an?|my|your|our|his|her|their|its|this|that|what",
    #"it(?:[\u0027\u2019]?s)?|not|no|never|now|still|just|also|always|only|already|currently|actually"#,
    "is|are|was|probably|really|too|very|so|in|on|at|under|by|with|from|for|to|up|out|about",
    "here|there|below|above",
    // German, French, Spanish, Portuguese, Italian
    "falsch|abgelaufen|nicht|noch|zu|sehr|das|der|die|gleich|richtig|weg|im|auf",
    "faux|mauvais|expiree?|trop|pas|le|la|les|dans|sur|incorrecte",
    "incorrect[ao]|caducad[ao]|expirad[ao]|mism[ao]|el|muy|en|errad[ao]|mesm[ao]",
    "nao|muito|o|na|no|sbagliat[ao]|scadut[ao]",
  ]
  /// A password told in a text: "the Netflix password is sunflower", "Password: sunflower".
  private static let toldPassword =
    #"(?:\#(anyPasswordName))(?: (?:for|to|of|on) [^.,:;!?\r\n]{1,40}?)?(?:[\u0027\u2019]s\b|\#(saysIt))[\p{Zs}\r\n]{0,3}(?:(?:now|still|just|currently|actually|always|also|probably)[ :]{1,2})?(?!(?:\#(noPassword))[.,;:!?)\u0022\u0027\u2019\u201d\u2026]{0,5}(?![^\t-\r\p{Z}])|https?:|www\.)(?=[^\t-\r\p{Z}]{0,20}[\p{L}\p{N}])"#

  /// Read before the text is put in lower case, since a random part can show in its capitals.
  private static let link =
    #"(?:[Hh][Tt][Tt][Pp][Ss]?://|\b[Ww][Ww][Ww]\.|\b[A-Za-z0-9\-]{1,63}(?:\.[A-Za-z0-9\-]{1,63}){1,5}/)[^\t-\r\p{Z}<>]{1,2000}"#
  private static let randomPart = [
    #"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"#,
    #"(?=[a-z]{0,40}\d)(?=\d{0,40}[a-z])[a-z0-9]{16}"#,
    #"(?<![a-z0-9_-])(?=[a-z0-9_-]{20})[a-z0-9_-]{0,200}(?=[a-z]{0,7}\d)(?=\d{0,7}[a-z])[a-z0-9]{8}"#,
    #"(?:token|code|key|otp|ticket)=[a-z0-9._~%-]{16}"#,
    // Twenty letters in a row are no word. Not in the host, which can be that long.
    #"(?<=[^/]/|[=#?])[a-z]{20}"#,
  ]
  /// Eight or more letters and digits of mixed case, but no words in CamelCase.
  private static let mixedCasePart =
    #"(?<=[^/]/|[=#?])(?!(?:(?:[A-Z][a-z]{2,40}){1,10}|(?:[A-Z][a-z]{1,40}){1,3})(?![A-Za-z0-9_\-]))(?=[a-z0-9_\-]{0,40}[A-Z][a-z0-9_\-]{0,40}[A-Z])(?=[A-Z0-9_\-]{0,40}[a-z][A-Z0-9_\-]{0,40}[a-z])[A-Za-z0-9_\-]{8}"#

  /// How far, in UTF-16 units, a mixed code may be from a keyword.
  private static let reach = 80

  // MARK: The rule

  private static let sender = expression(senderForms)
  private static let keyword = expression(passwordWords + codeWords)
  private static let keepPhrase = expression(keepPhrases)
  private static let number = expression(
    [digitsTogether, digitsSplit, digitsOneByOne, digitsSpelled] + rareSplits)
  private static let said = expression([saidDigits, toldPassword])
  private static let capital = expression(capitalCode)
  private static let signIn = expression(signInPhrases)
  private static let longNumber = expression(
    [longDigitsTogether, digitsSplit, typedDigits] + rareSplits)
  private static let mixedCode = expression(mixed)
  private static let links = expression([link])
  private static let random = expression(randomPart)
  private static let mixedCase = expression([mixedCasePart])
  private static let signInLink = expression([linkWords])
  private static let signInBody = expression(signInPhrases + passwordWords)

  public static func contains(_ text: String) -> Bool {
    let cased = folded(text)
    let body = cased.lowercased()
    if matches(sender, body) || matches(said, body) || matches(capital, cased) { return true }
    let keywords = ranges(keyword, body)
    if !keywords.isEmpty {
      if matches(number, body) || near(ranges(mixedCode, body), keywords) { return true }
    }
    if near(ranges(number, body), ranges(keepPhrase, body)) { return true }
    if matches(signIn, body), matches(longNumber, body) { return true }
    // Once for the whole text, not for each of its links: the sender decides how many there are.
    let asksToSignIn = matches(signInBody, body)
    let source = cased as NSString
    return ranges(links, cased).contains { range in
      let link = source.substring(with: range)
      let lower = link.lowercased()
      return (matches(random, lower) || matches(mixedCase, link))
        && (asksToSignIn || matches(signInLink, lower))
    }
  }

  private static let ignored = expression([
    #"[\u0300-\u036f\u20d0-\u20ff\p{Cf}\p{Default_Ignorable_Code_Point}]"#
  ])
  private static let digit = expression([#"\p{Nd}"#])

  /// The body with its capitals.
  static func folded(_ text: String) -> String {
    let bare = replaced(ignored, in: text.decomposedStringWithCompatibilityMapping, by: "")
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
