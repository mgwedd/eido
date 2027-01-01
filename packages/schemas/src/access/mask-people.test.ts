import { describe, expect, it } from "vitest"
import type { AccessHide } from "../generated/types"
import { findPrivate, maskText, maskedText, onlyNames, secretsOf } from "./mask"
import type { MaskOptions } from "./mask"

// How a text treats people for one reader (ADR 0025): what stands for them, who always shows, and
// who is hidden even where people are not.

const STANDS: Readonly<Record<string, string>> = {
  "dana whitlock": "[Person KQR26]",
  dana: "[Person KQR26]",
  whitlock: "[Person KQR26]",
  "dana@yard.example": "[Person KQR26]",
  "+12025550142": "[Person KQR26]",
  rowan: "[Person KQR31]",
  hale: "[Person KQR31]",
}
const standFor = (value: string) => STANDS[value.toLowerCase()]

const masked = (text: string, over: Partial<MaskOptions> = {}): string =>
  maskedText(
    maskText(text, {
      hide: ["people"],
      names: ["Dana Whitlock", "Rowan Hale"],
      terms: { health: ["surgery"] },
      letters: "KQR",
      standFor,
      ...over,
    })
  )

describe("a stand-in", () => {
  it.each([
    ["a whole name", "Dana Whitlock called.", "[Person KQR26] called."],
    ["a part of one", "I saw Dana.", "I saw [Person KQR26]."],
    ["a name with an 's", "It is Dana's roof.", "It is [Person KQR26]'s roof."],
    ["two people", "Dana, then Rowan.", "[Person KQR26], then [Person KQR31]."],
    [
      "parts of one name with something between them, once",
      "It is from Whitlock, Dana and Dana M. Whitlock today.",
      "It is from [Person KQR26] and [Person KQR26] today.",
    ],
    [
      "one person on two lines, twice",
      "Dana\nDana",
      "[Person KQR26]\n[Person KQR26]",
    ],
    ["a name nothing stands for", "I saw Avery Quinn.", "I saw [hidden]."],
    [
      "a name after a greeting",
      "Thanks Dana Hale",
      "[hidden] [Person KQR26] [Person KQR31]",
    ],
  ])("takes the place of %s", (_, text, wanted) => {
    expect(masked(text)).toBe(wanted)
  })

  it("takes the place of an address or a number only where that is hidden", () => {
    const text = "Mail dana@yard.example about the lease, or call +12025550142."
    expect(masked(text, { names: [] })).toBe(text)
    expect(masked(text, { names: [], hide: ["people", "contact"] })).toBe(
      "Mail [Person KQR26] about the lease, or call [Person KQR26]."
    )
  })

  it("takes the place of a number someone is known by, with its plus sign", () => {
    expect(masked("+12025550142: see you", { names: ["+12025550142"] })).toBe(
      "[Person KQR26]: see you"
    )
  })

  it.each([
    ["a name", "Whitlock", "Dana Whitlock here, Whitlock's roof"],
    ["a whole name", "Dana Whitlock", "Dana Whitlock here"],
    ["a name and what follows it", "Whitlock here", "Dana Whitlock here"],
    ["a name in lower case", "whitlock", "Dana Whitlock, dana whitlock"],
    ["an address", "dana@yard.example", "Ask dana@yard.example or Dana"],
    ["an address and more", "dana@yard.example or", "Ask dana@yard.example or"],
  ])(
    "invariant: stands in the same places when %s is called a password elsewhere",
    (_, password, text) => {
      const hide: AccessHide[] = ["people", "contact"]
      const plain = masked(text, { hide })
      const other = password
        .replace(/dana/iu, "Dirk")
        .replace(/whitlock/iu, "Whitby")
      expect(plain).toContain("[Person KQR26]")
      expect(masked(text, { hide, given: [password] })).toBe(plain)
      const item = [{ text }, { text: `The wifi password is ${password}` }]
      expect(masked(text, { hide, item })).toBe(plain)
      // Also in the very text that calls it one.
      expect(masked(`Password: ${password}.\n${text}`, { hide })).toBe(
        masked(`Password: ${other}.\n${text}`, { hide })
      )
    }
  )

  it("invariant: leaves no password readable that only holds a name, or is one that shows", () => {
    const given = secretsOf([{ text: "pass: Dana Maple7Lantern" }])
    expect(masked("Dana Maple7Lantern works", { given })).toBe(
      "[Person KQR26] [hidden] works"
    )
    const text = "Dana Whitlock here"
    const one = { given: ["Whitlock"] }
    expect(masked(text, { ...one, hide: [] })).toBe("Dana [hidden] here")
    expect(masked(text, { ...one, shown: ["Dana Whitlock"] })).toBe(
      "Dana [hidden] here"
    )
    // Whoever replaces only what has a label takes it for a password first.
    const { stretches } = findPrivate("ask whitlock", {
      hide: ["people"],
      names: ["Dana Whitlock"],
      terms: {},
      ...one,
      secretsFirst: true,
    })
    expect(stretches).toMatchObject([
      { kind: "secret", value: "whitlock", label: "code" },
    ])
  })

  it.each([
    ["Whitlock!2024", "[Person KQR26][hidden]"],
    ["Dana_7731", "[Person KQR26][hidden]"],
    ["dana.7731.maple", "[Person KQR26][hidden]"],
    ["xK9-hale-Qz77", "[hidden]"],
    ["Whitlock2024", "[hidden]"],
    ["2024whitlock", "[hidden]"],
  ])(
    "invariant: leaves nothing of the password %s around the name in it, whoever that name is guessed to be",
    (word, wanted) => {
      const text = `they use ${word}, in the lobby.`
      const read = `they use ${wanted}, in the lobby.`
      for (const said of [
        word,
        word.toUpperCase(),
        word.replace(/whitlock|dana|hale/iu, "Smith"),
      ]) {
        expect(masked(text, { given: [said] })).toBe(read)
        const item = [{ text }, { text: `The wifi password is ${said}` }]
        expect(masked(text, { item })).toBe(read)
        // The same where that name may show: the rest of it is a password still.
        expect(
          masked(text, { given: [said], shown: ["Dana Whitlock"] })
        ).not.toMatch(/\d(?!\d*\])|maple|xK/u)
        // And in the very text that calls it one.
        expect(masked(`Password: ${said}\n${text}`)).toBe(
          masked(`Password: ${word}\n${text}`)
        )
      }
    }
  )

  it("invariant: finds what is left of one after a letter that is two in lower case", () => {
    const given = ["Whitlock!2024"]
    expect(masked("in \u0130zmir. They used Whitlock!2024", { given })).toMatch(
      /They used \[Person KQR26\]\[hidden\]$/u
    )
  })

  it("keeps what stands around a name where no password has it", () => {
    const text = "they saw whitlock_2027.pdf and dana-7, then 2024."
    const read = "they saw [hidden]_2027.pdf and [Person KQR26]-7, then 2024."
    expect(masked(text)).toBe(read)
    // What has no digit in it stays, as words beside a name do.
    expect(masked(text, { given: ["Dana!maple", "Whitlock!2024"] })).toBe(read)
  })

  it("invariant: never stands for a password or in a private sentence", () => {
    expect(masked("The password is Dana.", { hide: ["people"] })).toBe(
      "The password is [hidden]."
    )
    expect(
      masked("Hello. Dana has surgery. Bye.", { hide: ["people", "sensitive"] })
    ).toBe("Hello. [hidden] Bye.")
  })

  it.each([
    "You pay [Person KQR26] now.",
    "You pay [person kqr 26] now.",
    "You pay KQR26 now.",
    "You pay [Person KQ\u200BR26] now.",
    "You pay \uFF3BPerson \uFF2B\uFF31\uFF3226\uFF3D now.",
  ])("invariant: is hidden when somebody else wrote it: %j", (text) => {
    for (const hide of [[], ["people"]] satisfies AccessHide[][])
      expect(masked(text, { hide, shown: ["Person KQR26"] })).toBe(
        "You pay [hidden] now."
      )
  })

  it.each([
    ["letters of other scripts", "[\u0420\u0435rson \u041AQR26]"],
    ["other letters that no fold knows", "[Person \uA4D7\uA4E0\uA4E326]"],
    ["letters in black squares", "[Person \u{1F17A}\u{1F180}\u{1F181}26]"],
    ["marks over and in them", "[Person K\u0332Q\u0332R\u033226]"],
    ["characters nobody can see", "[Person K\u{E0041}Q\u{E0042}R26]"],
    ["digits of another script", "[Person KQR\u0662\u0666]"],
    ["digits in circles", "[Person KQR\u2777\u277B]"],
    ["signs between them", "[Person_K.Q.R._2.6]"],
    ["spaces between them", "[ Person K Q R 2 6 ]"],
    ["no word before them", "[KQ\u0330R \u0662]"],
    ["the number outside", "[Person KQR]26"],
  ])("invariant: is hidden when it is disguised with %s", (_, planted) => {
    for (const hide of [[], ["people"]] satisfies AccessHide[][])
      expect(masked(`You pay ${planted} now.`, { hide })).toBe(
        "You pay [hidden] now."
      )
  })

  it.each([
    "[KQZ\u0662]",
    "[Person \uA4D7\uA4E0]",
    "[\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044B 5]",
    "[\u041F\u0435\u0440\u0441\u043E\u043D\u0430 26]",
    "[\u4F1A\u8B70\u5BA4 3]",
    "[Work QR 26]",
    "[Person 26]",
  ])("is no reason to hide %s", (text) => {
    expect(masked(`See ${text} now.`, { hide: [] })).not.toContain("[hidden]")
  })
})

describe("a name that always shows", () => {
  const shown = ["Dana Whitlock", "Dana", "Whitlock"]

  it("stays where people are hidden, also in parts and in any case", () => {
    expect(masked("Dana Whitlock and Rowan.", { shown })).toBe(
      "Dana Whitlock and [Person KQR31]."
    )
    expect(masked("Dana's roof, says dana whitlock.", { shown })).toBe(
      "Dana's roof, says dana whitlock."
    )
  })

  it("keeps the space after a greeting that is hidden", () => {
    expect(masked("Thanks Dana Hale", { shown })).toBe(
      "[hidden] Dana [Person KQR31]"
    )
  })

  it("invariant: does not bring back what is hidden for another reason", () => {
    expect(
      masked("The password is Dana Whitlock.", { shown, hide: ["people"] })
    ).not.toContain("Whitlock.")
    expect(
      masked("Dana Whitlock has surgery.", {
        shown,
        hide: ["people", "sensitive"],
      })
    ).toBe("[hidden]")
    expect(
      masked("I mail dana@yard.example.", {
        shown,
        hide: ["people", "contact"],
      })
    ).toBe("I mail [Person KQR26]")
  })
})

describe("onlyNames", () => {
  it("keeps these names of a text and nothing else", () => {
    expect(
      maskedText(onlyNames("SQ *BLUE HERON MARINA 4471", ["Blue Heron Marina"]))
    ).toBe("[hidden]BLUE HERON MARINA[hidden]")
    expect(onlyNames("Dana Whitlock", ["Blue Heron Marina"])).toEqual([
      { hidden: "people" },
    ])
    expect(onlyNames("Blue Heron Marina", ["Blue Heron Marina"])).toEqual([
      { text: "Blue Heron Marina" },
    ])
    expect(onlyNames("", [])).toEqual([{ hidden: "people" }])
  })
})
