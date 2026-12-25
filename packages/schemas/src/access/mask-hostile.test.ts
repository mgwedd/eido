import { describe, expect, it } from "vitest"
import { readsAsAddress } from "./exact"
import {
  findPrivate,
  holdsPassword,
  maskText,
  maskedText,
  sensitiveText,
} from "./mask"
import { ACCESS_HIDES } from "./model"

// Anyone can send a text that the finder reads. On these near-matches a pattern that backtracks
// without a bound takes hours, and a search that grows with the square of the text takes minutes.
// What stands here takes about a second at most.
const LONG = 200_000
const SOON = 10_000
const GAP = " ".repeat(5_000)

const terms = { health: ["surgery", "prescription"], legal: ["lawsuit"] }
const options = { hide: ACCESS_HIDES, names: ["Dana Whitlock"], terms }

function quickly(read: () => unknown): void {
  const started = performance.now()
  read()
  expect(performance.now() - started).toBeLessThan(SOON)
}

const long = (piece: string) =>
  `${piece.repeat(Math.ceil(LONG / piece.length))}!`

describe("two hundred thousand characters of near-matches", () => {
  it.each([
    // Sentences, letters, digits and signs.
    ".",
    "? ",
    "Dr. ",
    "a",
    "a ",
    "A",
    "1",
    "1 ",
    "A1-",
    "x-",
    "AB'",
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
    "https://a",
    "https://abcdefgh-",
    "://a:b",
    "-----BEGIN AAA-----",
    // The other kinds.
    "surgery. ",
    "a@",
    "a at b dot ",
    "a [at] b.",
    "a @ b . ",
    `${"a".repeat(64)}${GAP}`,
    "18 Fern ",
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
  ])("are read quickly: %j", { timeout: 60_000 }, (piece) => {
    const text = long(piece)
    quickly(() => findPrivate(text, options))
    quickly(() => findPrivate(text, { ...options, label: ["amount", "date"] }))
    quickly(() => holdsPassword(text))
    quickly(() => sensitiveText(text, terms))
    quickly(() => readsAsAddress(text))
  })

  it.each([
    ["passwords", (i: number) => `password is x${String(i)}y `],
    ["phrases", (i: number) => `passphrase is a b ${String(i)}\n`],
    ["codes", (i: number) => `code ab-${String(i + 1_000)} `],
    ["signs", (i: number) => `pw: ${"!".repeat(i % 600)}?\n`],
  ])("are read quickly: thousands of different %s", (_, piece) => {
    const text = Array.from({ length: LONG / 10 }, (_piece, i) => piece(i))
      .join("")
      .slice(0, LONG)
    quickly(() => findPrivate(text, options))
  })

  it("are read quickly: one key with a long tail", () => {
    const text = `sk-${"-".repeat(LONG)}at`
    quickly(() => findPrivate(text, options))
  })

  it.each(
    ["\t", " ", "\n", "."].flatMap((sign) =>
      [
        "password",
        "password for",
        "password is",
        "code is",
        "-----BEGIN AAA-----",
      ].flatMap((said) => [
        [said, sign, ""],
        [said, sign, "x"],
      ])
    )
  )(
    "is read quickly: %j, then one run of %j, then %j",
    (said, sign, end) => {
      const text = `${said}${sign.repeat(LONG)}${end}`
      quickly(() => findPrivate(text, options))
      quickly(() => holdsPassword(text))
    },
    60_000
  )

  it("are read quickly: one key with a long tail", () => {
    const text = `sk-${"-".repeat(LONG)}at`
    quickly(() => findPrivate(text, options))
  })

  it("answers a mix of them quickly", () => {
    const text = `${"A1-".repeat(4_000)} ${"at ".repeat(4_000)} ${"password ".repeat(1_000)}`
    quickly(() => maskedText(maskText(text, options)))
  })
})
