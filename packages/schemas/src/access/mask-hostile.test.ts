import { describe, expect, it } from "vitest"
import { readsAsAddress } from "./exact"
import {
  findPrivate,
  holdsPassword,
  maskText,
  maskedText,
  secretsOf,
  sensitiveText,
} from "./mask"
import { ACCESS_HIDES } from "./model"

// Anyone can send a text that the finder reads. On these near-matches a pattern that backtracks
// without a bound takes hours, and a search that grows with the square of the text takes minutes.
// How long is a matter of the machine, so each text is read at two sizes: the time may grow with the
// size, but not with its square.
const LONG = 48_000
const SHORT = LONG / 4
/** Below this many milliseconds the clock says nothing about growth. */
const NOISE = 300
const GAP = " ".repeat(5_000)

const terms = { health: ["surgery", "prescription"], legal: ["lawsuit"] }
const options = { hide: ACCESS_HIDES, names: ["Dana Whitlock"], terms }

/** Four times the text takes about four times as long, and sixteen times when it grows badly. */
function readsInTime(
  textOf: (size: number) => string,
  ...reads: readonly ((text: string) => unknown)[]
): void {
  const short = textOf(SHORT)
  const long = textOf(LONG)
  for (const read of reads) {
    const time = (text: string) => {
      const started = performance.now()
      read(text)
      return performance.now() - started
    }
    const most = 8 * Math.min(time(short), time(short)) + NOISE
    const first = time(long)
    // The machine may have been busy with something else.
    expect(first < most ? first : time(long)).toBeLessThan(most)
  }
}

const repeated = (piece: string) => (size: number) =>
  `${piece.repeat(Math.ceil(size / piece.length))}!`

const find = (text: string) =>
  findPrivate(text, { ...options, label: ["amount", "date"] })

describe("a long text of near-matches", () => {
  it.each([
    // Sentences, letters, digits and signs.
    ".",
    "? ",
    " ",
    " \n",
    "Dr. ",
    "a",
    "a ",
    "A",
    "1",
    "1 ",
    "A1-",
    "x-",
    "AB'",
    "Ab's ",
    `Ab's 40th${" ".repeat(60)}`,
    "w/ ",
    "w/A",
    "\u00BD ",
    "\u200B",
    "\u1161",
    // Passwords, codes, keys and links.
    "password ",
    "password: ",
    "password is Maple7 ",
    "password is ,,,,, ",
    `password for${" ".repeat(60)}`,
    `password for${GAP}`,
    `password${GAP}x`,
    `password is${GAP}`,
    `pass${GAP}x`,
    "pin:",
    "pw:!!!!",
    'password "is ',
    "passphrase is a b ",
    "recovery phrase\napple river ",
    "username a password ",
    "change the my own new password to ",
    "x is my new wifi ",
    "code ",
    "code $1 ",
    "sign in for 2024 ",
    "https://a",
    "https://abcdefgh-",
    "://a:b",
    "-----BEGIN AAA-----",
    // The same in other languages, and in a conversation.
    "passwort ",
    "das passwort für ",
    "passwort ist ",
    `passwort ist falsch${".".repeat(60)}`,
    `passwort${" ".repeat(60)}`,
    `passwort a${GAP}`,
    `passwort${"a".repeat(200)} `,
    "contraseña del wifi es muy ",
    "la clave ",
    "a senha e ",
    "x ist das neue passwort ",
    "şifre",
    "пароль это ",
    "密码",
    "密码是",
    "密码是a ",
    "パスワードはひま",
    "비밀번호는 해 ",
    "passwort \u201E",
    "password (",
    "wifi pass is ",
    "Mira: ",
    "Mira: a\n",
    `${"a".repeat(199)}:`,
    "Mira: what's the wifi password?\nTobin: sunflower\n",
    "Mira: wifi password?\nTobin: a!b\n",
    `Mira: wifi password?\nTobin: ${"ok ".repeat(50)}\n`,
    "\u{1E950}",
    // The other kinds.
    "surgery. ",
    "a@",
    "a at b dot ",
    "a [at] b.",
    "a @ b . ",
    `${"a".repeat(64)}${GAP}`,
    "18 Fern ",
    "4 Fern ",
    "4 Fern\n",
    "1 A ",
    "1 St. ",
    "1-",
    "flat 3",
    "flat 3, ",
    "apartment 3 ",
    `flat${GAP}`,
    "strasse ",
    "strasse",
    "Aa-",
    "Fern Stra\u00DFe ",
    "1 rue de la ",
    "calle A ",
    "Calle D'",
    "SW1A ",
    `account${GAP}`,
    "$1 12345 ",
    "1 March ",
    `\nAb${GAP}x`,
    `Tax Fern${"x".repeat(1_000)} `,
    "offer 1 ",
    "offer ",
    "pays is is ",
    "rent is 1k ",
    "12k offer ",
    "450,000 ",
    "1,",
    "240 a ",
    "kr ",
    "*",
    "*1",
    "..1",
    "x",
    "x447",
    "thanks ",
    "thanks,\n",
    "best,\n",
    `thanks${" ".repeat(60)}`,
    `regards,\n${"a".repeat(40)} `,
    "@a",
    "@ab.",
    "Ab_",
    "Ab-",
    "Dana_",
    "dana-",
    // Amounts and dates with their ends.
    "$ 1 ",
    "\u20AC",
    "$1,234",
    "1 234 ",
    "1'234'",
    "1,234.",
    "USD ",
    "USD1",
    "Rs. ",
    "1 million ",
    "2 bn",
    `$1${GAP}`,
    `kr${GAP}`,
    "Mondays",
    "Sat ",
    "Tue-",
    "2027-08-02",
    "2027-08-02T09:15:00.1",
    "02.08.",
    "2/8/",
    "2-5 ",
    "2 to 5 ",
    "2nd of ",
    "2 of August ",
    "12-Aug-",
    "Aug 2 to ",
    "August 2027",
    "May 1,",
    "14:30:",
    "9.30 ",
    "9 a.",
    "14h30",
    `August${GAP}2 `,
    // Questions with their answers, short notes, other languages and scripts.
    "what's the password? ",
    "what's the password?\n",
    "password? it's ",
    "password? a b ",
    "password?\nx: ",
    "what is the password?\nlantern copper ",
    "> password?\n",
    "On x wrote:\n",
    `On ${"a".repeat(200)}\n`,
    "app password ",
    "app password abcd efgh ",
    "backup codes abcd-efgh ",
    "abc-abc-",
    "login a / pw ",
    "login:/",
    `passwort f\u00FCr das ${"a".repeat(38)} `,
    `passwort${GAP}`,
    "mot de passe : ",
    "\u5BC6\u7801\u662F",
    `\u5BC6\u7801${GAP}`,
    "\u0664",
    "p\u0430ssword ",
    "\u0430a",
    // Payments, names and links without a sign.
    "send a b c 1234 ",
    "venmo 1,850 ",
    "1850.00",
    "a.",
    "a.bc/",
    "x.example/reset/8fk3 ",
    "@danaw ",
    "D\u00E1na ",
  ])("is read in time: %j", { timeout: 60_000 }, (piece) => {
    readsInTime(
      repeated(piece),
      find,
      holdsPassword,
      (text) => secretsOf([{ text, under: text.slice(0, 1_000) }]),
      (text) => sensitiveText(text, { terms, flags: ["project \\d+"] }),
      readsAsAddress
    )
  })

  it.each([
    ["passwords", (i: number) => `password is x${String(i)}y `],
    ["phrases", (i: number) => `passphrase is a b ${String(i)}\n`],
    ["codes", (i: number) => `code ab-${String(i + 1_000)} `],
    ["signs", (i: number) => `pw: ${"!".repeat(i % 600)}?\n`],
  ])("is read in time: thousands of different %s", (_, piece) => {
    readsInTime(
      (size) =>
        Array.from({ length: size / 10 }, (_piece, i) => piece(i))
          .join("")
          .slice(0, size),
      find
    )
  })

  // Whoever sends a text also chooses the name they go by.
  it.each([
    "-- -- --",
    "'' '' ''",
    "a-- b-- c--",
    ". . . zz",
    "_ _ _ zz",
    "a- -a a- -a zz",
    "\u{1F43B} \u{1F43B} \u{1F43B} zz",
    `${". ".repeat(500)}zz`,
  ])("is read in time with a sender called %j", { timeout: 60_000 }, (name) => {
    for (const piece of ["-", "- ", "' ", "a-", ". ", "_", "\u{1F43B} "])
      readsInTime(repeated(piece), (text) =>
        findPrivate(text, { ...options, names: [name] })
      )
  })

  it("is read in time: one key with a long tail", () => {
    readsInTime((size) => `sk-${"-".repeat(size)}at`, find)
  })

  it("is read in time: a mix of them", () => {
    readsInTime(
      (size) =>
        ["A1-", "at ", "password "]
          .map((piece) => piece.repeat(size / 15))
          .join(" "),
      (text) => maskedText(maskText(text, options))
    )
  })
})
