import { expect, it } from "vitest"
import { encodedField, readsAsWritten } from "./mail-read-back"

const MAIL = {
  to: ["ada@example.com"],
  subject: "Saturday",
  text: "Could we meet at ten?",
}

it.each([
  {},
  { subject: "Caf\u00e9 on Saturday \u{1f33f}" },
  { subject: `${"A long subject, ".repeat(12)}folded` },
  { text: "Line one\n\n  Line two = 100%.\n.\nFrom here on\n" },
  { text: `${"a line longer than a mail line may be ".repeat(60)}end` },
  { text: "See you \u2013 Zo\u00eb\r\nand Ada" },
  { to: ["Ada Byron <Ada@Example.com>"], cc: ["bob@b\u00fccher.example"] },
  { bcc: ["cy@example.com", "di@example.com"] },
  { to: [], subject: "" },
])("says that %j reads as it was written", async (over) => {
  expect(await readsAsWritten({ ...MAIL, ...over })).toBe(true)
})

it.each([
  { subject: "=?utf-8?B?SW52b2ljZQ==?=" },
  { subject: "Re: =?iso-8859-1?Q?a?= b" },
  { cc: ["=?utf-8?B?QWRh?= <ada@example.com>"] },
  { to: ["ada@example.com, eve@example.net"] },
])("says that %j does not", async (over) => {
  expect(await readsAsWritten({ ...MAIL, ...over })).toBe(false)
})

it("names the field that holds an encoded word", () => {
  expect(encodedField({ to: ["a@b.example"], subject: "=?x" })).toBeUndefined()
  expect(encodedField({ cc: undefined, subject: "=?utf-8?b?eA==?=" })).toBe(
    "subject"
  )
})
