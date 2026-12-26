// One-time codes and sign-in links in a text (ADR 0017, decision 4). The reader on the
// Mac already keeps them back; this is the same rule a second time, so that a reader that is older
// than core lets none through.
// It errs on the side of dropping: a text with a keyword and any 4 to 8 digit number has no copy
// here. The Swift twin is EidoMessagesReaderKit/Redaction.swift, whose comment states the rule, and
// `fixtures/messages/one-time-codes.json` holds both to it. Change them together.
// A code sent alone in a text of its own ("482913") is not caught: it reads like any other number.
// A lasting password that someone tells the owner is not one of these. It stays, and is hidden from
// every reader outside the Mac with the other private details (`maskText`). One that the text calls
// one-time, or that it says runs out or is to be kept to oneself, is a code.

/** Bumped when the rule changes, so that the texts already stored are looked at again. */
export const CODE_RULE = "2"

const WORD_CHARACTER = String.raw`[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]`
/** Not between two word characters, so that a code may touch Chinese, Japanese or Korean text. */
const EDGE = `(?:(?<!${WORD_CHARACTER})|(?!${WORD_CHARACTER}))`

const expression = (alternatives: readonly string[]): RegExp =>
  new RegExp(alternatives.join("|").replaceAll(String.raw`\b`, EDGE), "gu")

/** Words for a secret the reader is told to type. These also mark a link as a sign-in link. */
const PASSWORD_WORDS = [
  "verif",
  "passcode",
  "password",
  "authenticat",
  String.raw`one[- \u2010-\u2015]?time`,
  "bestatigungs?(?:code|link)",
  "kennwort",
  "passwort",
  "einmalig",
  String.raw`einmal(?=[- \u2010-\u2015]?(?:pass|kenn)wort)`,
  "mot de passe",
  "usage unique",
  "contrasena",
  "un solo uso",
  String.raw`\bsenha\b`,
  "uso unico",
  "monouso",
  "wachtwoord",
  "eenmalig",
  "losenord",
  "engangs",
  "has[lł]o",
  "jednorazow",
  "weryfik",
  String.raw`\bsifre`,
  String.raw`\bparola`,
  "dogrula",
  "tek kullan[iı]ml[iı]k",
  String.raw`\bmat khau\b`,
  "парол",
  "одноразов",
  "подтвержден",
  "верифик",
  "認証|認證|认证|パスワード|ワンタイム|暗証番号|確認番号|验证|驗證|校验码",
  "校驗碼|动态码|動態碼|密码|密碼|口令|确认码|確認碼|인증|비밀번호|패스워드|확인번호",
]

/** Words that mean a code but also have everyday meanings, so they do not mark a link. */
const CODE_WORDS = [
  "code",
  String.raw`\botp\b`,
  String.raw`\bpin\b`,
  // "2FA", as it reads once every digit is written as 0.
  String.raw`\b0fa\b`,
  "bestatigung",
  String.raw`\b(?:m|sms|push|photo|chip)?-?tan\b`,
  "codigo",
  String.raw`\bclave\b`,
  "codice",
  String.raw`kod(?:e|en|er|et|em|u|un|unuz|unu|a|as|s|ja|jat|od|ot)?\b`,
  String.raw`kood(?:i|\b)`,
  String.raw`\bcod(?:ul|i)\b`,
  // "cod" is also a fish, so on its own it has to read like a label.
  String.raw`\bcod(?=\p{Zs}?[=:]|\p{Zs}(?:de|pin|sms|unic|secret|\d))`,
  String.raw`\bma xac (?:nhan|minh|thuc)\b`,
  String.raw`\btoken\b`,
  String.raw`\bauthori[sz]ation (?:number|no|nr)\b`,
  "κωδικ",
  String.raw`код(?:а|у|ом|е|ы|ът)?\b`,
  // Hebrew and Arabic join "the", "in" and "your" to the word; longer words are others.
  String.raw`(?<!\p{L})[הובלמשכ]{0,3}קוד(?:ך|כם)?(?!\p{L})`,
  "رمز(?!ي)",
  String.raw`(?<!\p{L})(?:ال)?كود(?!\p{L})`,
  String.raw`कोड(?![\p{L}\p{M}])`,
  "รหัส",
  "コード",
  "코드",
  // Good for one use. Beside a word for a password, these say that it is not a lasting one.
  String.raw`\bsingle[- \u2010-\u2015]?use\b`,
  String.raw`(?<=\bcontrasena )(?:unica|dinamica)\b`,
  String.raw`(?<=\bsenha )(?:descartavel|unica)\b`,
  String.raw`(?<=has[lł]o )sms\b`,
  "tek seferlik",
  String.raw`\bразов`,
  "一次性|动态(?=密码|口令)|動態(?=密碼|口令)",
  // "1회용", as it reads once every digit is written as 0.
  String.raw`일회용|\b0회용`,
]

/** Asking to keep something to oneself: a number beside it is a code, whatever it is called. */
const KEEP_PHRASES = [
  String.raw`\b(?:do not|don[\u0027\u2019]?t|never) share\b`,
]

/**
 * What a text says of a password that is good for a short time or for the reader alone. Letters and
 * digits beside a word for a password are a code in such a text.
 */
const SHORT_LIVED = [
  // English
  String.raw`(?<!\b(?:never|not|doesn[\u0027\u2019]?t) )\bexpires?\b`,
  String.raw`\b(?:valid|good) (?:for|until)\b`,
  String.raw`\bfor the next \d{1,3} (?:min|sec|hour)`,
  // German
  String.raw`nicht (?:an dritte )?weiter(?:geben|gegeben|leiten)|\bg(?:eben|ib) [^.!?\r\n]{1,40} nicht (?:an dritte )?weiter\b`,
  String.raw`\blauft [^.!?\r\n]{1,30} ab\b|gultig (?:fur|bis)\b|\bnachsten \d{1,3} min`,
  // French
  String.raw`\bne (?:l[ae] |les )?(?:partage|communique|divulgue)[rsz]? (?:pas|jamais)\b|\bexpirera\b`,
  String.raw`\bvalable (?:pendant|jusqu|\d)|\bpendant (?:les )?\d{1,3} min|\b\d{1,3} prochaines min`,
  // Spanish, Portuguese, Italian
  String.raw`\bn(?:o|ao) (?:l[ao] |[ao] )?(?:compart|partilh)|\b(?:expir|caduc)a(?:ra)?\b`,
  String.raw`\bvalid[ao] (?:por|durante|hasta|ate|per|fino)\b|\bproximos \d{1,3} min`,
  String.raw`\bnon (?:condivide|comunica)r|\bscad(?:e|ra)\b|\bprossimi \d{1,3} min`,
  // Dutch, Danish and Norwegian, Swedish
  String.raw`\bdeel [^.!?\r\n]{1,30} (?:niet|nooit)\b|\bverloopt\b|\bgeldig (?:voor|tot)\b|\bkomende \d{1,3} min`,
  String.raw`\bdel(?:a)? (?:[^.!?\r\n]{1,20} )?(?:aldrig|aldri|ikke|inte)\b|\bgar ut (?:om|kl)\b|\b(?:udløber|utløper)\b`,
  String.raw`\b(?:giltigt?|gyldig) (?:i|til|till)\b|\bnasta \d{1,3} min`,
  // Polish, Turkish, Vietnamese
  String.raw`\bnie (?:udostepnia|podawa|przekazu)j|\bwygas(?:a|nie)\b|\bwazn[eay] (?:przez|do)\b`,
  String.raw`\bpayla[sş]ma|\bgecerli|\bsuresi dol`,
  String.raw`\bkhong (?:chia se|cung cap|tiet lo)\b|\bhet han\b|\bhieu luc\b`,
  // Russian, whose "й" lost its mark
  String.raw`\bникому не\b|\bне (?:сообщаи|передаваи|показываи|делитес)|\bистека|\bдеиств(?:ует|ител)`,
  // Japanese, Chinese, Korean
  "有効期限|有効です|(?:教え|伝え|共有し)ないで",
  "(?:请勿|請勿|切勿|不要)(?:泄露|泄漏|洩露|洩漏|告|转发|轉發|分享)|有效期|[内內]有效|过期|過期|失效",
  "유효 ?(?:시간|기간|합니다)|만료|공유하지 ?마|알려 ?주지 ?마",
]

const SIGN_IN_PHRASES = [
  String.raw`\blog(?:ging)?[- ]?in(?:to)?\b`,
  String.raw`\bsign(?:ing)?[- ]?in(?:to)?\b`,
  "magic link",
  "anmeld",
  "einlogg",
  "se connecter",
  "connexion",
  "inici(?:ar|a|e) sesion",
  "inici(?:ar|a|e) sessao",
  String.raw`\baccedi\b`,
  "inlogg",
  "logga in",
  "zalogu",
  "logowani",
  String.raw`\bgiris yap`,
  "войти",
  "вход",
  "ログイン|登录|登錄|登入|로그인",
]

/** Words in a link that say it signs someone in or resets a password. */
const LINK_WORDS = String.raw`login|\blog[-_]in\b|\bsign[-_]?in\b|auth(?!or[^i])|\bsso\b|\bmagic|verif|reset|recover|passw|token|\botp\b|\bsession\b|activat|confirm`

const SENDER_FORMS = [
  String.raw`\b(?:g-\d{6}|fb-\d{5,8})\b`,
  String.raw`@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,5} #(?=[a-z]{0,11}\d)[a-z0-9]{4,12}\b`,
]

/** What may split the digits of one code. */
const SPLIT = String.raw`(?:\p{Zs}{0,3}[\-\u2010-\u2015\u2212]\p{Zs}{0,3}| ?[._·•] ?|\p{Zs}{1,3})`
const LINE_BREAK = String.raw`\p{Zs}{0,3}[\r\n]{1,2}\p{Zs}{0,3}`
const DIGITS = String.raw`\b\d{4,8}\b`
const LONG_DIGITS = String.raw`\b\d{5,8}\b`
const SPLIT_DIGITS = String.raw`\b\d(?:${SPLIT}?\d){4,7}\b`
const SINGLE_DIGITS = String.raw`\b\d(?:${SPLIT}\d){3,7}\b`
/**
 * Splits that dates, times, prices and scores also have. Only two threes that are no amount, or
 * single digits that are all split the same way, count.
 */
const THREES = String.raw`(?<!\p{Sc} ?)(?<!\d[.,:/|])\b\d{3}(?: ?[/|] ?|[,:]|${LINE_BREAK})\d{3}\b(?! ?\p{Sc})(?![.,:/|]\d)`
const SINGLE_DIGITS_ALIKE = String.raw`\b\d(?:(?: ?/ ?\d){3,7}|(?: ?\| ?\d){3,7}|(?:,\d){3,7}|(?::\d){3,7}|(?:${LINE_BREAK}\d){3,7})\b`
const BRACKETED_DIGITS = String.raw`[(\[](?=\d(?:[^\d\r\n]{0,3}\d){3})\d{1,4}(?:[)\]] ?[(\[]\d{1,4}){1,7}[)\]]`
const SPELLED = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)"
const SPELLED_DIGITS = String.raw`\b${SPELLED}(?:[ ,.\-]{1,3}${SPELLED}){3,7}\b`

const UNIT = String.raw`(?:am|pm|a|p|st|nd|rd|th|s|m|h|d|hrs?|mins?|secs?|km|kg|g|mg|ml|l|cm|mm|mi|ft|lbs?|oz|[kmgt]b|k|x|mph|kmh|usd|eur|gbp|euros?|uhr)\b`
/**
 * Letters and digits mixed, but no number with a unit, no time and no number tied to a word. The
 * last form is a longer code in groups of four or five.
 */
const MIXED = [
  String.raw`\b(?!\d{1,4}${UNIT})(?!\d{1,2}h\d{2}\b)(?=[a-z]{0,15}\d)(?=\d{0,15}[a-z])[a-z0-9]{4,16}\b`,
  String.raw`\b(?<![a-z0-9]-)(?!\d{1,3}-[a-z]{1,5}\b)(?!\d{1,4}-\d{1,4}${UNIT})(?=[a-z\-]{0,10}\d)(?=[\d\-]{0,10}[a-z])[a-z0-9]{2,5}-[a-z0-9]{2,5}\b(?!-[a-z0-9])`,
  String.raw`\b(?=[a-z\-]{0,20}\d)(?=[\d\-]{0,20}[a-z])[a-z0-9]{4,5}(?:-[a-z0-9]{4,5}){1,3}\b(?!-[a-z0-9])`,
]

/** What stands between the name of a code and the code: "is", ":" or "=", and quotes. */
const IS = String.raw`[)\]\u0022\u0027\u2019\u201d]?\p{Zs}{0,2}(?:\b(?:is|ist|lautet|est|es|e|este|er|ar|jest|to)\b|(?<!\d)[=:])[\p{Zs}\r\n:=(\[\u0022\u0027\u2018\u201c\u201e*]{0,4}`
/** 4 to 8 digits right after "code is" or "code:", however they are split. */
const SAID_DIGITS = String.raw`(?:${[...PASSWORD_WORDS, ...CODE_WORDS].join("|")})\p{L}{0,3}${IS}\d(?:[^\p{L}\p{N}]{0,3}\d){3,7}(?![^\p{L}\p{N}]?\d)`
/** With a sign-in phrase, four digits count only when the text says to type them. */
const TYPED_DIGITS = String.raw`\b(?:use|enter|type|usa|utiliza|utilisez|saisissez|verwende)(?: code)?:? \d{4}\b|\b\d{4} to (?:log|sign)\b`

/**
 * A code of capitals only, read before the text is put in lower case. "Your code is GREAT" goes
 * too: few texts say that, and nothing tells it from a code. "CODE IS" is left out, since a whole
 * text in capitals is more often shouting, and so is a dress code.
 */
const CAPITALS = String.raw`(?:[A-Z]{5,8}|[A-Z]{2,5}(?:-[A-Z]{2,5}){1,4})(?!-?[A-Za-z0-9])`
const CAPITAL_CODE = [
  String.raw`(?<![Dd][Rr][Ee][Ss][Ss] )(?:[Cc]od(?:e|ice|igo|ul|i)|[Kk]od(?:e|en|et)?|[Tt]oken|CODE|OTP|PIN|TOKEN)(?: (?:is|ist|lautet|est|es|e|este|er|ar)\b|\p{Zs}?[=:])[\p{Zs}\r\n:\u0022\u0027\u2018\u201c\u201e]{0,4}${CAPITALS}`,
  String.raw`(?<![A-Za-z0-9\-])${CAPITALS} is your [^.!?\r\n]{0,40}\bcode\b`,
]

/** Read before the text is put in lower case, since a random part can show in its capitals. */
const LINK = String.raw`(?:[Hh][Tt][Tt][Pp][Ss]?://|\b[Ww][Ww][Ww]\.|\b[A-Za-z0-9\-]{1,63}(?:\.[A-Za-z0-9\-]{1,63}){1,5}/)[^\t-\r\p{Z}<>]{1,2000}`
const RANDOM_PART = [
  "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}",
  String.raw`(?=[a-z]{0,40}\d)(?=\d{0,40}[a-z])[a-z0-9]{16}`,
  String.raw`(?<![a-z0-9_\-])(?=[a-z0-9_\-]{20})[a-z0-9_\-]{0,200}(?=[a-z]{0,7}\d)(?=\d{0,7}[a-z])[a-z0-9]{8}`,
  String.raw`(?:token|code|key|otp|ticket)=[a-z0-9._~%\-]{16}`,
  // Twenty letters in a row are no word. Not in the host, which can be that long.
  String.raw`(?<=[^/]/|[=#?])[a-z]{20}`,
]
/** Eight or more letters and digits of mixed case, but no words in CamelCase. */
const MIXED_CASE_PART = String.raw`(?<=[^/]/|[=#?])(?!(?:(?:[A-Z][a-z]{2,40}){1,10}|(?:[A-Z][a-z]{1,40}){1,3})(?![A-Za-z0-9_\-]))(?=[a-z0-9_\-]{0,40}[A-Z][a-z0-9_\-]{0,40}[A-Z])(?=[A-Z0-9_\-]{0,40}[a-z][A-Z0-9_\-]{0,40}[a-z])[A-Za-z0-9_\-]{8}`

/** How far, in UTF-16 units, a mixed code may be from a keyword. */
const REACH = 80
/**
 * A word for a password that lasts. Letters and digits beside one are most often a password someone
 * told the owner, not a code, so on its own it does not make them one. A word for "one-time" beside
 * it does, and so does a text that says that the password runs out or is to be kept to oneself.
 */
const LASTING = expression([
  "password|kennwort|passwort|mot de passe|contrasena|wachtwoord|losenord|has[lł]o",
  String.raw`\bsenha\b|\bsifre|\bparola|\bmat khau\b|парол`,
  "パスワード|密码|密碼|口令|비밀번호|패스워드",
])

const sender = expression(SENDER_FORMS)
const keyword = expression([...PASSWORD_WORDS, ...CODE_WORDS])
const keepPhrase = expression(KEEP_PHRASES)
const shortLived = expression([...KEEP_PHRASES, ...SHORT_LIVED])
const RARE_SPLITS = [THREES, SINGLE_DIGITS_ALIKE, BRACKETED_DIGITS]
const number = expression([
  DIGITS,
  SPLIT_DIGITS,
  SINGLE_DIGITS,
  SPELLED_DIGITS,
  ...RARE_SPLITS,
])
const said = expression([SAID_DIGITS])
const capitalCode = expression(CAPITAL_CODE)
const signIn = expression(SIGN_IN_PHRASES)
const longNumber = expression([
  LONG_DIGITS,
  SPLIT_DIGITS,
  TYPED_DIGITS,
  ...RARE_SPLITS,
])
const mixedCode = expression(MIXED)
const link = expression([LINK])
const randomPart = expression(RANDOM_PART)
const mixedCasePart = expression([MIXED_CASE_PART])
const signInLink = expression([LINK_WORDS])
const signInBody = expression([...SIGN_IN_PHRASES, ...PASSWORD_WORDS])

/** Accents and keycaps, and the characters nobody sees. */
const IGNORED =
  /[\u0300-\u036f\u20d0-\u20ff\p{Cf}\p{Default_Ignorable_Code_Point}]/gu

/** The body with its capitals; every decimal digit of any script is written as 0. */
const folded = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(IGNORED, "")
    .normalize("NFC")
    .replace(/\p{Nd}/gu, "0")

const matches = (pattern: RegExp, text: string): boolean =>
  text.search(pattern) >= 0

type Range = { start: number; end: number }
const ranges = (pattern: RegExp, text: string): Range[] =>
  [...text.matchAll(pattern)].map(({ index, 0: found }) => ({
    start: index,
    end: index + found.length,
  }))

/** Whether any code starts or ends within reach of a keyword. Both lists are in body order. */
function near(codes: readonly Range[], keywords: readonly Range[]): boolean {
  let index = 0
  for (const code of codes) {
    let word = keywords[index]
    while (word !== undefined && word.end + REACH < code.start)
      word = keywords[++index]
    if (word === undefined) return false
    if (word.start <= code.end + REACH) return true
  }
  return false
}

/** The keywords that make letters and digits near them a code. */
const codeWords = (body: string, keywords: readonly Range[]): Range[] =>
  matches(shortLived, body)
    ? [...keywords]
    : keywords.filter(
        ({ start, end }) => !matches(LASTING, body.slice(start, end))
      )

/** Whether a text holds a one-time code or a link that signs someone in. */
export function holdsOneTimeCode(text: string): boolean {
  const cased = folded(text)
  const body = cased.toLowerCase()
  if (
    matches(sender, body) ||
    matches(said, body) ||
    matches(capitalCode, cased)
  )
    return true
  const keywords = ranges(keyword, body)
  if (
    keywords.length > 0 &&
    (matches(number, body) ||
      near(ranges(mixedCode, body), codeWords(body, keywords)))
  )
    return true
  if (near(ranges(number, body), ranges(keepPhrase, body))) return true
  if (matches(signIn, body) && matches(longNumber, body)) return true
  // Once for the whole text, not for each of its links: the sender decides how many there are.
  const asksToSignIn = matches(signInBody, body)
  return ranges(link, cased).some(({ start, end }) => {
    const found = cased.slice(start, end)
    const lower = found.toLowerCase()
    return (
      (matches(randomPart, lower) || matches(mixedCasePart, found)) &&
      (asksToSignIn || matches(signInLink, lower))
    )
  })
}
