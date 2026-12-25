import { describe, expect, it } from "vitest"
import {
  readShippedSensitivity,
  SENSITIVITY_DEFAULT_PATH,
} from "../sensitivity"
import { maskTexts, restoreJson } from "./masking"
import type { HideOptions } from "./masking"

// Synthetic people and addresses only: example domains and 555 numbers.

const PATTERNS = readShippedSensitivity(SENSITIVITY_DEFAULT_PATH).patterns

const mask = (text: string, names: string[] = []) =>
  maskTexts([text], names, PATTERNS)
const only = (text: string, names: string[] = []) =>
  mask(text, names).texts[0] ?? ""

describe("maskTexts", () => {
  it.each([
    [
      "an address",
      "write to dana.reyes@example.com today",
      "dana.reyes",
      "EMAIL",
    ],
    ["a link", "see https://example.com/p?token=abc123 now", "token", "LINK"],
    ["a bare link", "see www.example.org/dana now", "example.org", "LINK"],
    ["a US phone", "call (555) 010-4477 now", "4477", "PHONE"],
    ["an international phone", "call +44 20 7946 0958 now", "0958", "PHONE"],
    ["a street address", "at 42 North Main Street by noon", "Main", "ADDRESS"],
    ["a booking code", "ref QX7R2P9 please", "QX7R2P9", "CODE"],
    ["a long number", "order 48213377 shipped", "48213377", "NUMBER"],
  ])("replaces %s", (_, text, secret, kind) => {
    const { texts, restore } = mask(text)
    expect(texts[0]).not.toContain(secret)
    expect(texts[0]).toMatch(new RegExp(`${kind}_[A-Z]{6}`))
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it("replaces a name in full, in part and in capitals, and leaves the common word", () => {
    const text =
      "Will Reyes wrote. Will said REYES will pay. reyes, will and Willow stay."
    const masked = only(text, ["will reyes"])
    expect(masked).not.toMatch(/Will Reyes|\bWill\b|REYES/)
    expect(masked).toContain("will pay")
    expect(masked).toContain("Willow stay")
    expect(mask(text, ["will reyes"]).restore(text)).toBe(text)
  })

  it("does not mask the small words of an organisation's name", () => {
    const masked = only("The parcel is at the depot. Bank of Example wrote.", [
      "The Bank of Example",
    ])
    expect(masked).toMatch(/^The parcel is at the depot\. /)
    expect(masked).not.toContain("Example")
  })

  it("masks names in scripts with accents and outside Latin", () => {
    const masked = only("José Ñíguez and Мария met.", ["José Ñíguez", "Мария"])
    expect(masked).not.toMatch(/José|Ñíguez|Мария/)
  })

  it("gives one value one label across every text, and different values different ones", () => {
    const { texts } = maskTexts(
      ["a@example.com b@example.com", "a@example.com"],
      [],
      PATTERNS
    )
    const [first = "", second = ""] = (texts[0] ?? "").split(" ")
    expect(first).not.toBe(second)
    expect(texts[1]).toBe(first)
  })

  it("draws new labels for each request, so two requests cannot be linked", () => {
    const labels = new Set(
      Array.from({ length: 20 }, () => only("a@example.com"))
    )
    expect(labels.size).toBeGreaterThan(1)
  })

  it("never uses a label the mail already holds", () => {
    // The first six draws spell AAAAAA, which the text holds; the next six spell BBBBBB.
    let draws = 0
    const text = "EMAIL_AAAAAA wrote from a@example.com"
    const { texts, restore } = maskTexts(
      [text],
      [],
      {},
      {
        random: () => (draws++ < 6 ? 0 : 1),
      }
    )
    expect(texts[0]).toBe("EMAIL_AAAAAA wrote from EMAIL_BBBBBB")
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it("does not mask a label again when a person has a label's word as a name", () => {
    const text = "Email Person at a@example.com"
    const { texts, restore } = mask(text, ["Email Person"])
    expect(texts[0]).toMatch(/^PERSON_[A-Z]{6} at EMAIL_[A-Z]{6}$/)
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it("leaves a label it did not make as it is", () => {
    expect(mask("a@example.com").restore("PERSON_QQQQQQ")).toBe("PERSON_QQQQQQ")
  })

  it("skips a malformed pattern and an empty name, and treats a name as text, not a pattern", () => {
    const { texts } = maskTexts(["a+b (x) Dana"], ["", "(x", "Dana"], {
      bad: "(",
      extra: "a\\+b",
    })
    expect(texts[0]).toMatch(/^OTHER_[A-Z]{6} \(x\) PERSON_[A-Z]{6}$/)
  })
})

/** What each label stands for, in order, with the kind; the shipped patterns are left out. */
const found = (text: string, hide: HideOptions = {}, patterns = {}) => {
  const { texts, restore } = maskTexts([text], [], patterns, { hide })
  const masked = texts[0] ?? ""
  expect(restore(masked)).toBe(text)
  return [...masked.matchAll(/([A-Z]+)_[A-Z]{6}/g)].map((label) => [
    label[1],
    restore(label[0]),
  ])
}

describe("account and card numbers", () => {
  // Card numbers from the ranges processors publish for tests, and invented account numbers.
  it.each([
    ["13 digits", "4222222222222"],
    ["16 digits", "5555555555554444"],
    ["19 digits", "6304000000000000000"],
    ["spaces", "5555 5555 5555 4444"],
    ["hyphens", "5555-5555-5555-4444"],
    ["spaced hyphens", "5555 - 5555 - 5555 - 4444"],
    ["no-break spaces", "5555\u00a05555\u00a05555\u00a04444"],
    ["mixed gaps", "5555 5555-5555 4444"],
    ["a line break", "5555 5555\n5555 4444"],
    ["groups of 4, 4, 4, 4 and 3", "6304 0000 0000 0000 000"],
    ["groups of 4, 6 and 5", "3782 822463 10005"],
    ["groups of 4, 6 and 4", "3056 930902 5904"],
    ["an IBAN without gaps", "NL00EXMP0123456789"],
    ["an IBAN in groups", "FR00 1234 5678 9012 3456 78X0 123"],
    ["an IBAN in lower case", "nl00 exmp 0123 4567 89"],
    ["an IBAN with letters late", "MT00 EXMP 0110 0001 2345 MTLC AST0 01S"],
    ["a sort code", "12-34-56"],
    ["account groups", "12-3456-78901-00"],
    ["3-2-4 groups", "000 12 3456"],
  ])("takes %s whole, with the shipped patterns and without", (_, number) => {
    const text = `Pay ${number}, then write.`
    expect(found(text)).toEqual([["NUMBER", number]])
    expect(found(text, PATTERNS)).toEqual([["NUMBER", number]])
  })

  it.each([
    ["DE00 1234 5678 9012 3456 78 for the rent", " for the rent"],
    ["BE00 1234 5678 9012 PAID today", " PAID today"],
    ["5555 5555 5555 4444 12/29", " 12/29"],
  ])("stops where the number in %j ends", (text, rest) => {
    expect(only(text)).toMatch(new RegExp(`^NUMBER_[A-Z]{6}${rest}$`))
  })

  it("takes account groups whole even where some look like a phone number", () => {
    expect(only("Pay 12-3456-7890123-00 now")).not.toMatch(/\d/)
  })

  it.each([
    "202 555 0199",
    "020 7946 0999",
    "0161 496 0999",
    "0664 123 4567",
    "0171 1234567",
    "1800 555 0199",
    "06 12 34 56 78",
  ])("leaves nothing of %s when it comes after another number", (phone) => {
    for (const before of [
      "AT00 1234 5678 9012 3456\n",
      "AT00 1234 5678 9012 3456 ",
      "KL12-3456\n",
      "KL12-3456 ",
      "+44 20 7946 0999/",
      "+1 202 555 0199/",
      "5555555555554444/",
      "5555 5555 5555 4444 ",
    ])
      expect(only(`Ref ${before}${phone} now`)).not.toMatch(/\d/)
  })

  it.each([
    "4111 1111 1111 1234 94105",
    "4111 1111 1111 1234 567 94105",
    "ES00 2100 0418 4502 0005 1332 12500",
    "BE00 5390 0754 7034 12500",
    "FR00 2004 1010 0505 0001 3M02 606 12500",
  ])("leaves nothing of %s, whose last number is no phone", (number) => {
    expect(only(`Pay ${number} now`)).not.toMatch(/\d/)
  })

  it("keeps a code whole after another number", () => {
    expect(only("Order 5 1234-A303-6577")).toMatch(/^Order 5 [A-Z]+_[A-Z]{6}$/)
  })

  it("leaves nothing of a phone number that a card number is joined to", () => {
    expect(only("Ref 0161 496 0999/5555555555554444 now")).not.toMatch(/\d/)
  })

  it.each([
    "020 7946 0999",
    "0161 496 0999",
    "+44 20 7946 0999",
    "(202) 555-0199",
  ])("leaves nothing of %s when a card number follows", (phone) => {
    for (const gap of [" ", "\n"])
      expect(only(`Ring ${phone}${gap}5555 5555 5555 4444 now`)).not.toMatch(
        /\d/
      )
  })

  it("takes spaced digits that the text calls an account or a sort code", () => {
    expect(found("Sort code 12 34 56, account number: 1234 5678.")).toEqual([
      ["NUMBER", "12 34 56"],
      ["NUMBER", "1234 5678"],
    ])
  })

  it("never leaves the rest of a run readable when a pattern stops inside it", () => {
    const patterns = { phone: "\\d{10}" }
    expect(found("ref 202555014799 ok", {}, patterns)).toEqual([
      ["PHONE", "202555014799"],
    ])
    expect(found("ref 2025550147/33.4x ok", {}, patterns)).toEqual([
      ["PHONE", "2025550147/33.4x"],
    ])
    expect(found("sum 12345,67 due")).toEqual([["NUMBER", "12345,67"]])
  })
})

describe("national phone numbers", () => {
  it.each([
    "020 7946 0999",
    "(020) 7946 0999",
    "0161 496 0999",
    "01632 960 999",
    "01632 960999",
    "07700-900-999",
    "01 99 00 99 99",
    "01.99.00.99.99",
    "030 23125 999",
    "0491 570 156",
    "(02) 5550 1234",
    "0044 20 7946 0999",
    "1300 975 707",
    "(202) 555-0199",
    "202-555-0199",
    "202.555.0199",
    "1-202-555-0199",
    "600 123 456",
    "555-0199",
  ])("takes %s whole", (phone) => {
    expect(found(`Ring ${phone} or write.`)).toEqual([["PHONE", phone]])
  })
})

describe("numbers next to other numbers and words", () => {
  it.each([
    "202 555-0199",
    "1(202)555-0199",
    "1 (202) 555-0199",
    "(202)5550199",
    "49-(202)-555-0199",
    "011 202 555 0199",
    "921 2025550199",
    "0191 078 175059",
  ])("takes %s whole, whatever its gaps", (phone) => {
    expect(found(`Ring ${phone} or write.`)).toEqual([["PHONE", phone]])
    expect(found(`Ring ${phone} or write.`, PATTERNS)).toEqual([
      ["PHONE", phone],
    ])
  })

  it("leaves nothing of two phone numbers joined by a slash", () => {
    expect(only("Ring 0161 496 0999/0161 496 0888 now")).not.toMatch(/\d/)
  })

  it("takes an address on the line after a number", () => {
    for (const number of ["+44 (672)-555-0199", "5555 5555 5555 4444"])
      expect(only(`Ring ${number}\n12 Oak Street now`)).toMatch(
        /^Ring (?:[A-Z]+_[A-Z]{6}\s?)+ now$/
      )
  })

  // Two numbers side by side: whichever a rule finds first, nothing of the other may stay.
  const shapes = [
    "202 555 0199",
    "(202) 555-0199",
    "+1 202 555 0199",
    "020 7946 0999",
    "+44 7700 900123",
    "07700 900 123",
    "0161 496 0999",
    "0664 123 4567",
    "030 12345678",
    "06 12 34 56 78",
    "1800 555 0199",
    "4111 1111 1111 1234",
    "4111111111111234",
    "3782 822463 10005",
    "BE00 5390 0754 7034",
    "ES00 2100 0418 4502 0005 1332",
    "GB00EXMP12345678901234",
    "12-34-56",
    "46-A303-6577",
    "12 Oak Street",
  ]
  it.each(shapes)("leaves nothing of %s beside another number", (one) => {
    for (const two of shapes)
      for (const gap of [" ", "\n", ", ", "/", "-", " / "])
        expect(
          only(`Ref ${one}${gap}${two} now`).replace(/[A-Z]+_[A-Z]{6}/g, ""),
          `${one}${gap}${two}`
        ).toMatch(/^Ref [\s,/-]* now$/)
  })

  it("takes a code joined to a word", () => {
    expect(only("PIN 8841-Hudson")).not.toMatch(/\d/)
    expect(only("ref 2073-20-41May")).not.toMatch(/\d/)
    expect(only("the HUDSON-LINE train")).toBe("the HUDSON-LINE train")
  })

  it("takes the letters and digits before a match as well as after it", () => {
    const patterns = { phone: "555\\d{4}" }
    expect(found("ref x77-5550199y ok", {}, patterns)).toEqual([
      ["PHONE", "x77-5550199y"],
    ])
  })

  it("restores a label that a reply joins to a word that is itself a kind", () => {
    const { texts, restore } = maskTexts(["Ann wrote"], ["Ann"], {})
    const label = texts[0]?.split(" ")[0] ?? ""
    for (const word of ["DATE", "CODE", "NUMBER"])
      expect(restore(`${word}_${label}`)).toBe(`${word}_Ann`)
  })

  it("restores a label that text follows without a space", () => {
    const text = "a@example.com(555) 010-0100x"
    const { texts, restore } = maskTexts([text], [], {})
    expect(texts[0]).toMatch(/^EMAIL_[A-Z]{6}PHONE_[A-Z]{6}$/)
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it.each([
    "1234 17 Avenue SW",
    "1015 4 Street SW",
    "12 3B Main Street",
    "10250 101 Street NW",
  ])("takes the numbered street %j", (street) => {
    expect(only(`At ${street} now`)).not.toMatch(/\d/)
  })

  it.each(["12-34-56-A7B", "123-456-789-XK4", "46-A303-6577"])(
    "takes the code %s whole",
    (code) => {
      expect(only(`Ref ${code} now`, [])).toMatch(/^Ref [A-Z]+_[A-Z]{6} now$/)
    }
  )

  it.each(["AB12 CDEF GHIJ KLM4 plans", "groups 1-2-3 and 1-10-100"])(
    "leaves %j, which only looks like an account",
    (text) => {
      expect(only(text)).toBe(text)
    }
  )
})

describe("many names", () => {
  it("takes a hyphenated name before a shorter name inside it", () => {
    expect(only("Mary-Ann Lee", ["Ann Lee", "Mary-Ann Jones"])).not.toMatch(
      /Mary|Ann|Lee/
    )
    expect(
      only("Maria Reyes-Cruz", ["Maria Reyes", "Dana Reyes-Cruz"])
    ).not.toMatch(/Maria|Reyes|Cruz/)
  })

  it("leaves nothing of a phone number that a name is joined to", () => {
    expect(only("Ring 0296 815 2083-May", ["May Will"])).not.toMatch(/\d|May/)
  })

  it.each([
    ["5555555555554444-O'Neil", "Pat O'Neil"],
    ["5555 5555 5555 4444-Ann-Lee", "Ann-Lee Park"],
    ["5555 5555 5555 4444-Jérôme Petit", "Jérôme Petit"],
    ["RENÉE-5555555555554444", "Renée Roy"],
    ["JÉRÔME-www.example.com", "Jérôme Petit"],
  ])("leaves nothing of a name joined to a number: %s", (joined, name) => {
    expect(
      only(`Ref ${joined} paid`, [name]).replace(/[A-Z]+_[A-Z]{6}/g, "#")
    ).toMatch(/^Ref [# -]+ paid$/)
  })

  it("finds a full name in any case, with letters that fold into others", () => {
    for (const text of ["JOSÉ STRAUẞ", "josé strauß", "José Strauß"])
      expect(only(text, ["José Strauß"])).not.toMatch(/stra|jos/iu)
    expect(only("ΝΙΚΟΣ ΛΑΖΑΡΟΣ", ["Νίκος Λάζαρος", "Νικος Λαζαρος"])).toMatch(
      /^PERSON_[A-Z]{6}$/
    )
  })

  it("masks each full name and each part, whatever order they come in", () => {
    // "ann" is no other word, so it goes in lower case too; "will" above stays.
    const text =
      "ANN lee-park wrote to Ann, Lee-Park and Bo Ann Li. ann may go."
    const { texts } = maskTexts([text], ["Bo Ann Li", "Ann Lee-Park"], {})
    expect(texts[0]?.replace(/PERSON_[A-Z]{6}/g, "#")).toBe(
      "# wrote to # and #. # may go."
    )
  })

  it.each([
    [256, 4],
    [32, 60],
  ])("stays fast with %i participants of %i words", (people, words) => {
    const word = (n: number) =>
      `Q${[...String(n)].map((d) => "abcdefghij"[Number(d)]).join("")}`
    const names = Array.from({ length: people }, (_, i) =>
      Array.from({ length: words }, (_, j) => word(i * words + j)).join(" ")
    )
    const text = "a@1 Qba ".repeat(3_000)
    const start = performance.now()
    const { texts } = maskTexts([text], names, PATTERNS)
    expect(performance.now() - start).toBeLessThan(3_000)
    expect(texts[0]).not.toContain("Qba")
  })

  it("takes a name repeated all through a mail, written in many ways", () => {
    const names = Array.from({ length: 48 }, (_, i) =>
      [...i.toString(2).padStart(6, "0")]
        .map((bit, j) => (bit === "1" ? "AL" : "al").charAt(j % 2))
        .join("")
        .replace(/(..)(?=.)/g, "$1 ")
    )
    const text = "Al ".repeat(8_000)
    const { texts, restore } = maskTexts([text], names, PATTERNS)
    expect(texts[0]).not.toContain("Al")
    expect(restore(texts[0] ?? "")).toBe(text)
  })
})

describe("what is not an identifying number", () => {
  it.each([
    "Version 10.15.7 replaces v2.4.1 and 1.2.10.",
    "Room 204, floor 3, seats 12 and 14.",
    "We counted 350 people, 1,200 cups and 12 000 000 stars.",
    "In 2024 2025 2026 2027 sales rose by 0.125.",
    "Open 05.07.2027 1030, 5-07-2027 1030 and 2027-08-02 2027-08-09.",
    "Pages 100-120, the 2026-2027 season, a 3-2 win.",
    "On 02-08-2027 it was 10 000 000 000 to one.",
  ])("leaves %j as it is", (text) => {
    expect(only(text)).toBe(text)
  })
})

describe("amounts and dates", () => {
  const both = { amounts: true, dates: true }

  it("stay readable unless asked for, each on its own", () => {
    const text = "Paid $20.00 on 2027-08-02 at 14:30, a Monday."
    expect(only(text)).toBe(text)
    expect(found(text, { amounts: true })).toEqual([["AMOUNT", "$20.00"]])
    expect(found(text, { dates: true }).map(([, value]) => value)).toEqual([
      "2027-08-02",
      "14:30",
      "Monday",
    ])
  })

  it.each([
    "$5",
    "$1,234.56",
    "$ 40",
    "£7.10",
    "€1.234,56",
    "1.234,56 €",
    "1 234 €",
    "US$75",
    "$5k",
    "£2.5M",
    "€3 million",
    "EUR 45",
    "GBP 1,000.00",
    "45 eur",
    "$90 USD",
    "20 Dollars",
    "3 million euros",
    "50 pence",
    "CHF 1'250.50",
    "Rs. 500",
    "250 kr",
    "₹250,000",
    "€123456789",
    "$20-30",
    "7,654.32",
  ])("takes the amount %s whole", (amount) => {
    expect(found(`It was ${amount} in all.`, both)).toEqual([
      ["AMOUNT", amount],
    ])
  })

  it.each([
    "2027-08-02",
    "2027/8/2",
    "2027-08-02T09:15:00Z",
    "02/08/2027",
    "2/8/27",
    "2 Sept.",
    "02.08.2027",
    "02.08.27",
    "02-08-2027",
    "2 August 2027",
    "2nd of August",
    "2 Aug",
    "12-Aug-2027",
    "2-5 August",
    "2 to 5 August 2027",
    "August 2",
    "Aug. 2nd, 2027",
    "AUGUST 2 2027",
    "August 2027",
    "5 May",
    "5th may",
    "5 may 2027",
    "Wednesday",
    "tuesdays",
    "Thu",
    "14:30",
    "9:05 pm",
    "9 a.m.",
    "9.30pm",
    "10-11am",
    "14h30",
  ])("takes the date or time %s whole", (date) => {
    expect(found(`Not before ${date}, then.`, both)).toEqual([["DATE", date]])
  })

  it("takes a short weekday before a date", () => {
    expect(found("Sat 2 August or Sun 3pm", both)).toEqual([
      ["DATE", "Sat"],
      ["DATE", "2 August"],
      ["DATE", "Sun"],
      ["DATE", "3pm"],
    ])
  })

  it.each([
    "You may come, and only 12 may attend.",
    "The sun was out, we sat down and may march 12 miles.",
    "Version 10.15.7 replaces v2.4.1 and 1.2.10.",
    "Room 204, floor 3, seats 12 and 14, open 24/7.",
    "We counted 350 people, 1,200 cups and 5k steps.",
    "Add 1/2 cup and 2.5 spoons, 3 marks out of 10.",
    "They won 3-2; it rose 4% in the second half.",
    "Am I on time? I am.",
  ])("leaves %j as it is", (text) => {
    expect(found(text, both)).toEqual([])
  })
})

describe("hostile input", () => {
  // The largest message the proxy takes is 24 KiB; these are four times that. A pattern that
  // backtracks without a bound takes minutes here, and a quadratic one takes seconds.
  const SIZE = 96 * 1024
  it.each([
    ["digits", "1"],
    ["spaced digits", "1 "],
    ["zeros", "0 0"],
    ["groups of four", "2027 "],
    ["brackets", "(0"],
    ["plus signs", "+1 "],
    ["letters", "a"],
    ["capitals", "A-"],
    ["code-like groups", "AB12 "],
    ["thousands", "1,111"],
    ["hyphens", "1-1-"],
    ["day and month starts", "1 to 1 may "],
    ["spaces", " "],
    ["spaces after a digit", `1${" ".repeat(999)}`],
    ["street starts", "1 A "],
    ["times", "1:1"],
    ["currency", "$ 1 "],
    ["addresses written out", "a at b dot "],
    ["bracketed addresses", "a [at] b"],
    ["spaced addresses", "a @ b . "],
    ["letters before a long gap", `${"a".repeat(64)}${" ".repeat(5_000)}`],
    ["a letter that folding widens", "\u00bd "],
  ])("masks a long text of %s in time", { timeout: 30_000 }, (_, unit) => {
    const read = (size: number) => {
      const text = `${unit.repeat(Math.ceil(size / unit.length))}!`
      const start = performance.now()
      const masked = maskTexts([text], [], PATTERNS, {
        hide: { amounts: true, dates: true },
      })
      return { text, ...masked, took: performance.now() - start }
    }
    // Four times the text takes about four times as long, on a slow machine too, and sixteen times
    // when a pattern grows with its square. Below 300 ms the clock says nothing about growth.
    const most = 8 * Math.min(read(SIZE / 4).took, read(SIZE / 4).took) + 300
    let whole = read(SIZE)
    // The machine may have been busy with something else.
    if (whole.took >= most) whole = read(SIZE)
    const { text, texts, restore, took } = whole
    expect(took).toBeLessThan(most)
    expect(restore(texts[0] ?? "")).toBe(text)
  })
})

describe("what every other hiding finds too", () => {
  it.each([
    ["The wifi password is hunterhunter, ok?", "hunterhunter"],
    ["Your sign-in code is 4829.", "4829"],
    ["Password: correct horse battery", "horse"],
  ])("invariant: a password or a code never goes: %s", (text, secret) => {
    const { texts, restore } = mask(text)
    expect(texts[0]).not.toContain(secret)
    expect(texts[0]).toMatch(/CODE_[A-Z]{6}/)
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it("takes an address however it is written, and gives it back as it was", () => {
    for (const address of [
      "dana [at] greenhouse [dot] example",
      "dana at greenhouse dot com",
      "dana\uff20greenhouse.example",
      "dana\u200b@greenhouse.example",
    ]) {
      const { texts, restore } = mask(`Write to ${address} soon`)
      expect(texts[0]).toMatch(/^Write to EMAIL_[A-Z]{6} soon$/)
      expect(restore(texts[0] ?? "")).toBe(`Write to ${address} soon`)
    }
  })

  it("keeps the words that only may be private, since a summary needs them", () => {
    const text = "Lunch with Avery Quinn on Tuesday for $20, my sister says."
    expect(only(text)).toBe(text)
  })

  it("gives back every character as it was, whatever folding would change", () => {
    const text =
      "Cafe\u0301 \u1112\u1161 \uff76\uff9e \u00bd\u00a0h: \uff14\uff18\uff12\uff11\uff13\uff13, \ufb01n"
    const { texts, restore } = mask(text)
    expect(texts[0]).toMatch(/NUMBER_[A-Z]{6}, \ufb01n$/)
    expect(restore(texts[0] ?? "")).toBe(text)
  })
})

describe("several texts of one request", () => {
  it("invariant: a password that one of them gives away goes from all", () => {
    const { texts, restore } = maskTexts(
      [
        "Re: velvetharbor",
        "The wifi password is velvetharbor.",
        "4829",
        "Gate code",
      ],
      [],
      PATTERNS
    )
    expect(texts.join("\n").replace(/CODE_[A-Z]{6}/g, "#")).toBe(
      "Re: #\nThe wifi password is #.\n#\nGate code"
    )
    expect(texts[0]?.slice(4)).toBe(/CODE_[A-Z]{6}/.exec(texts[1] ?? "")?.[0])
    expect(texts.map(restore)).toEqual([
      "Re: velvetharbor",
      "The wifi password is velvetharbor.",
      "4829",
      "Gate code",
    ])
  })
})

describe("a label in an address of a reply", () => {
  const { texts, restore } = maskTexts(
    ["Dana wrote to ada@greenhouse.example, see https://greenhouse.example/x"],
    ["Dana"],
    PATTERNS
  )
  const [person = "", email = "", link = ""] =
    texts[0]?.match(/[A-Z]+_[A-Z]{6}/g) ?? []

  it.each([
    `https://site.example/?q=${person}`,
    `site.example/${person}`,
    `www.site.example?${person}`,
    `https://site.example/a,(${person})`,
    `[more](https://site.example/${person})`,
    `[more](<https://site.example/a ${person}>)`,
    `<a href="https://site.example/a ${person}">`,
    `https:\\\\site.example\\${person}`,
    `mailto:x@site.example?body=${person}`,
    `mailto:${email}?body=${person}`,
    `https://${person}.site.example`,
    `${person}.site.example`,
    `${person}@site.example`,
    `https://site.example/?u=${link}`,
    `https://site.example/${"a".repeat(2_000)}${person}`,
  ])("invariant: is not turned back into its value: %s", (reply) => {
    expect(restore(reply)).toBe(reply)
  })

  it.each([
    [`${person}, see ${link}.`, "Dana, see https://greenhouse.example/x."],
    [
      `Ask "https://site.example" or ${person}`,
      'Ask "https://site.example" or Dana',
    ],
    [`(${person}/${email})`, "(Dana/ada@greenhouse.example)"],
    [`[${person}](mailto:${email})`, "[Dana](mailto:ada@greenhouse.example)"],
    [`See ${person}.pdf`, "See Dana.pdf"],
    [`Thanks to ${person}.Then we left`, "Thanks to Dana.Then we left"],
    [`<${link}> ${person}`, "<https://greenhouse.example/x> Dana"],
  ])("is turned back beside one: %s", (reply, restored) => {
    expect(restore(reply)).toBe(restored)
  })
})

describe("restoreJson", () => {
  it("keeps the reply valid JSON when an original holds a quote or a backslash", () => {
    const original = 'Dana "D\\" Reyes'
    const restored = restoreJson(
      '{"lines":[{"text":"PERSON_AAAAAA paid","cites":["m1"]}]}',
      (text) => text.replace("PERSON_AAAAAA", original)
    )
    expect(JSON.parse(restored)).toEqual({
      lines: [{ text: `${original} paid`, cites: ["m1"] }],
    })
  })

  it("restores a reply that is not JSON as text", () => {
    expect(restoreJson("not json X", (t) => t.replace("X", "Dana"))).toBe(
      "not json Dana"
    )
  })
})
