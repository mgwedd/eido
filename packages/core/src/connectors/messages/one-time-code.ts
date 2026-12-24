// One-time codes in a text (ADR 0017, decision 4). The reader on the Mac already keeps them back;
// this is the same rule a second time, so that a reader that is older than core lets none through.
// It errs on the side of dropping: a text with a keyword and any 4 to 8 digit number has no copy
// here. The Swift twin is EidoMessagesReaderKit/Redaction.swift, whose comment states the rule, and
// `fixtures/messages/one-time-codes.json` holds both to it. Change them together.

/** Bumped when the rule changes, so that the texts already stored are looked at again. */
export const CODE_RULE = "1"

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
  "one[- ]time",
  "bestatigungs?(?:code|link)",
  "kennwort",
  "passwort",
  "einmalig",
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
  String.raw`kod(?:en|et|em|u|un|unuz|unu)?\b`,
  String.raw`код(?:а|у|ом|е|ы)?\b`,
  "コード",
  "코드",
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
const SPLIT = String.raw`(?: ?[\-\u2010-\u2015\u2212._·•] ?|\p{Zs}{1,3})`
const DIGITS = String.raw`\b\d{4,8}\b`
const LONG_DIGITS = String.raw`\b\d{5,8}\b`
const SPLIT_DIGITS = String.raw`\b\d(?:${SPLIT}?\d){4,7}\b`
const SINGLE_DIGITS = String.raw`\b\d(?:${SPLIT}\d){3,7}\b`
const SPELLED = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)"
const SPELLED_DIGITS = String.raw`\b${SPELLED}(?:[ ,.\-]{1,3}${SPELLED}){3,7}\b`

const UNIT = String.raw`(?:am|pm|a|p|st|nd|rd|th|s|m|h|d|hrs?|mins?|secs?|km|kg|g|mg|ml|l|cm|mm|mi|ft|lbs?|oz|[kmgt]b|k|x|mph|kmh|usd|eur|gbp|euros?|uhr)\b`
/** Letters and digits mixed, but no number with a unit, no time and no number tied to a word. */
const MIXED = [
  String.raw`\b(?!\d{1,4}${UNIT})(?!\d{1,2}h\d{2}\b)(?=[a-z]{0,9}\d)(?=\d{0,9}[a-z])[a-z0-9]{4,10}\b`,
  String.raw`\b(?<![a-z0-9]-)(?!\d{1,3}-[a-z]{1,5}\b)(?!\d{1,4}-\d{1,4}${UNIT})(?=[a-z\-]{0,10}\d)(?=[\d\-]{0,10}[a-z])[a-z0-9]{2,5}-[a-z0-9]{2,5}\b(?!-[a-z0-9])`,
]

const LINK = String.raw`(?:https?://|\bwww\.|\b[a-z0-9\-]{1,63}(?:\.[a-z0-9\-]{1,63}){1,5}/)[^\s<>]{1,2000}`
const RANDOM_PART = [
  "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}",
  String.raw`(?=[a-z]{0,40}\d)(?=\d{0,40}[a-z])[a-z0-9]{16}`,
  String.raw`(?<![a-z0-9_\-])(?=[a-z0-9_\-]{20})[a-z0-9_\-]{0,200}(?=[a-z]{0,7}\d)(?=\d{0,7}[a-z])[a-z0-9]{8}`,
  String.raw`(?:token|code|key|otp|ticket)=[a-z0-9._~%\-]{16}`,
]

/** How far, in UTF-16 units, a mixed code may be from a keyword. */
const REACH = 80

const sender = expression(SENDER_FORMS)
const keyword = expression([...PASSWORD_WORDS, ...CODE_WORDS])
const number = expression([DIGITS, SPLIT_DIGITS, SINGLE_DIGITS, SPELLED_DIGITS])
const signIn = expression(SIGN_IN_PHRASES)
const longNumber = expression([LONG_DIGITS, SPLIT_DIGITS])
const mixedCode = expression(MIXED)
const link = expression([LINK])
const randomPart = expression(RANDOM_PART)
const signInLink = expression([LINK_WORDS])
const signInBody = expression([...SIGN_IN_PHRASES, ...PASSWORD_WORDS])

/** Accents and keycaps, and the characters nobody sees. */
const IGNORED =
  /[\u0300-\u036f\u20d0-\u20ff\p{Cf}\p{Default_Ignorable_Code_Point}]/gu

/** The body as the patterns read it; every decimal digit of any script is written as 0. */
const folded = (text: string): string =>
  text
    .normalize("NFKD")
    .toLowerCase()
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

/** Whether any code starts or ends within reach of a keyword. */
const near = (codes: readonly Range[], keywords: readonly Range[]): boolean =>
  codes.some((code) =>
    keywords.some(
      (word) => word.end + REACH >= code.start && word.start <= code.end + REACH
    )
  )

/** Whether a text holds a one-time code or a link that signs someone in. */
export function holdsOneTimeCode(text: string): boolean {
  const body = folded(text)
  if (matches(sender, body)) return true
  const keywords = ranges(keyword, body)
  if (
    keywords.length > 0 &&
    (matches(number, body) || near(ranges(mixedCode, body), keywords))
  )
    return true
  if (matches(signIn, body) && matches(longNumber, body)) return true
  return ranges(link, body).some(({ start, end }) => {
    const found = body.slice(start, end)
    return (
      matches(randomPart, found) &&
      (matches(signInLink, found) || matches(signInBody, body))
    )
  })
}
