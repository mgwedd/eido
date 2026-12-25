import { afterEach, describe, expect, it } from "vitest"
import { setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { ANSWER_MAX_BYTES } from "./answers"
import { cleanText, detailLeft, redactDetails } from "./redact"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

function rules() {
  current = setup()
  return current.policy.sensitivity
}

const redact = (text: string) => redactDetails(cleanText(text), rules())

describe("each kind of detail becomes its label", () => {
  it.each([
    // Links
    ["Book at https://venue.example/a?b=1 now.", "Book at [link] now."],
    ["See ftp://venue.example/file today", "See [link] today"],
    ["Open www.venue.example today", "Open [link] today"],
    ["Open venue.example/book today", "Open [link] today"],
    ["The router is 192.0.2.7 now", "The router is [link] now"],
    ["Use mailto:avery today", "Use [link] today"],
    // Mail addresses
    ["Write to avery@venue.example.invalid today", "Write to [email] today"],
    ["Write to avery\uff20venue\uff0eexample today", "Write to [email] today"],
    ["Write to avery&#64;venue today", "Write to [email] today"],
    ["Write to avery@localhost today", "Write to [email] today"],
    // Street addresses
    ["It is at 12 Oak Tree Lane now", "It is at [address] now"],
    ["It is at 221B Baker Street now", "It is at [address] now"],
    ["It is at 9 Harbour Square now", "It is at [address] now"],
    ["It is at 12 Harbour View now", "It is at [address] now"],
    ["Ring at apartment 4 today", "Ring at [address] today"],
    ["The hall, flat 3b, is free", "The hall, [address], is free"],
    ["Er wohnt Lindenstraße 14 jetzt", "Er wohnt [address] jetzt"],
    ["Au 12 rue de la Gare demain", "Au [address] demain"],
    ["En Calle Mayor 8 ahora", "En [address] ahora"],
    ["Send it to PO Box 77 today", "Send it to [address] today"],
    ["Near SW1A 2AA today", "Near [address] today"],
    ["Near K1A 0B1 today", "Near [address] today"],
    // Phone numbers
    ["Call +44 20 7946 0018 today", "Call [phone] today"],
    ["Call 555-010-0199 today", "Call [phone] today"],
    ["Call 555-0199 or 5550123 today", "Call [phone] or [number] today"],
    ["Appelez le 01.42.68.53.00 demain", "Appelez le [phone] demain"],
    // Account numbers
    ["Pay 12345678 today", "Pay [number] today"],
    ["Pay acct_1234567 today", "Pay [code] today"],
    ["Pay GB29 NWBK 6016 1331 9268 19 today", "Pay [number] today"],
    ["Sort 12-34-56 today", "Sort [number] today"],
    ["The card ending in 4242 failed", "The card ending in [number] failed"],
    ["Card 4111 1111 1111 1111 ok", "Card [number] ok"],
    ["Card 4111-1111-1111-1111/2 ok", "Card [number] ok"],
    ["Card 3782 822463 10005 ok", "Card [number] ok"],
    // Codes
    ["Your code: 482 177 today", "Your code: [code] today"],
    ["Booking QX7R2T is confirmed", "Booking [code] is confirmed"],
    ["Booking qx7r2t is confirmed", "Booking [code] is confirmed"],
    ["The password is swordfish today", "The password is [code] today"],
    ["Your PIN 4821 works", "Your PIN [code] works"],
    ["Use code 48 21 77 today", "Use code [code] today"],
  ])("%s", (text, expected) => {
    expect(redact(text)).toBe(expected)
  })
})

describe("what an answer needs stays readable", () => {
  it.each([
    "Avery Quinn and Dr. Sofía Núñez-Lee agreed on the Riverside plan.",
    "The offer of 2026-03-04 ends on 24/12/2026 at 10:30, or 9:15-11:45.",
    "The total is 1,250,000 for 2024-2026, so 3 of 12 seats at 95.50 are left.",
    "See report.pdf, page 12.",
    "Sales stayed flat 3 months in a row.",
    "Lunch at noon, then the venue at 3.30pm.\n\tBring 4 chairs.",
  ])("%s", (text) => {
    const config = rules()
    expect(redactDetails(cleanText(text), config)).toBe(text)
    expect(detailLeft(text, config)).toBe(false)
  })
})

describe("cleanText", () => {
  it("folds what hides or reorders text, and keeps line breaks", () => {
    expect(cleanText("a\u202eb\u2066c\u0007d\u3164e\u2028f\r\ng\th")).toBe(
      "abcde\nf\ng\th"
    )
  })
})

it("reads hostile text of the largest answer's size in bounded time", () => {
  const config = rules()
  for (const part of [
    " ",
    "a",
    "1",
    "a.",
    "1 ",
    "a1-",
    "code ",
    "card ",
    ":",
    "12 A ",
    "rue de ",
  ]) {
    const text = `code card${part.repeat(Math.ceil(ANSWER_MAX_BYTES / part.length))}!`
    // This thread's own time, so that a busy machine does not count.
    const started = process.threadCpuUsage()
    detailLeft(redactDetails(cleanText(text), config), config)
    const { user, system } = process.threadCpuUsage(started)
    expect((user + system) / 1000, JSON.stringify(part)).toBeLessThan(1_000)
  }
}, 60_000)

describe("detailLeft finds a detail no label covers", () => {
  it.each([
    ["a spelled-out address", "avery at venue dot example"],
    ["a stray at sign", "avery q @"],
    ["a spelled-out host", "go to venue dot com"],
    ["a spaced host", "go to venue .com"],
    ["a spelled-out number", "call five five five oh one"],
    ["digits and words mixed", "call 5 five 5 zero 1 nine 9"],
    ["digits split by commas", "call 5, 5, 5, 0, 1, 9, 9"],
    ["digits across lines", "555\n01\n99"],
    ["digits of another script", "call \u0665\u0665\u0665"],
    ["a detail a label did not take", "call 5550199123"],
  ])("%s", (_label, text) => {
    expect(detailLeft(text, rules())).toBe(true)
  })

  it("does not take the labels themselves for details", () => {
    expect(
      detailLeft(
        "Write to [email] or call [phone]; the code is [code], the card [number], at [address], see [link].",
        rules()
      )
    ).toBe(false)
  })
})
