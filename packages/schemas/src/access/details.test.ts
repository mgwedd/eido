import { describe, expect, it } from "vitest"
import { CLEAN_DIAL_MAX, cleanDetails } from "./details"
import type { CleanDetailOptions } from "./details"
import { cleanText } from "./stand-ins"

const terms = { health: ["surgery"], legal: ["lawsuit"] }
const find = (text: string, options: Omit<CleanDetailOptions, "terms"> = {}) =>
  cleanDetails(text, { terms, ...options })
const list = (text: string, options?: Omit<CleanDetailOptions, "terms">) =>
  find(text, options).map(({ type, value }) => `${type}: ${value}`)

describe("cleanDetails", () => {
  it.each([
    ["paid to account 4471 2290.", ["Account: 4471 2290"]],
    ["Invoice #A-2044 is late", ["Number: A-2044"]],
    [
      "Send GB82 WEST 1234 5698 7654 32",
      ["Account: GB82 WEST 1234 5698 7654 32"],
    ],
    ["It is 4000 0012 3456 7899 ok", ["Account: 4000 0012 3456 7899"]],
    ["Write to dana@yard.example", ["Email: dana@yard.example"]],
    ["It is at https://yard.example/slip", ["Link: https://yard.example/slip"]],
    ["It is on yard.example now", ["Link: yard.example"]],
    ["Meet at 18 Pier Road", ["Address: 18 Pier Road"]],
    ["It is at Lindenstraße 18", ["Address: Lindenstraße 18"]],
    ["They moved to SW1A 1AA", ["Address: SW1A 1AA"]],
    ["We live at 18 rue des Lilas", ["Address: 18 rue des Lilas"]],
    ["Call 555-0142", ["Phone: 555-0142"]],
    ["It needs $1,850 now", ["Amount: $1,850"]],
    ["Come by on March 3, 2027", ["Date: March 3, 2027"]],
    ["We live in Lisbon", ["Place: Lisbon"]],
    ["He works for Harbor Yachts", ["Company: Harbor Yachts"]],
    ["Should Dana Whitlock pay?", ["Person: Dana Whitlock"]],
    ["I saw Dana's boat", ["Person: Dana"]],
    ["My sister agreed", []],
    ["Thanks! Should I pay?", []],
  ])("%s", (text, expected) => {
    expect(list(text)).toEqual(expected)
  })

  it("gives one person one number, by full or first name", () => {
    const [dana] = find("Then Dana Whitlock called. I asked Dana to wait.")
    expect(dana).toMatchObject({ n: 1, value: "Dana Whitlock" })
    expect(dana?.spans).toEqual([
      { from: 5, to: 18 },
      { from: 35, to: 39 },
    ])
    const names = [{ type: "Person" as const, value: "Dana Whitlock" }]
    expect(
      find("Dana Whitlock called. I asked Dana to wait.", { names })
    ).toHaveLength(1)
  })

  it("hides a name everywhere once it is found, also at the start of a sentence", () => {
    const text =
      "I met Dana Whitlock. Dana left. Did Whitlock call Dr. Ortiz? Dr. May"
    const [dana, ortiz] = find(text)
    expect(dana?.spans.map(({ from, to }) => text.slice(from, to))).toEqual([
      "Dana Whitlock",
      "Dana",
      "Whitlock",
    ])
    expect(ortiz?.spans).toHaveLength(1)
  })

  it("keeps a first name apart when two people have it", () => {
    expect(list("I met Dana Whitlock and Dana Reed. I like Dana.")).toEqual([
      "Person: Dana Whitlock",
      "Person: Dana Reed",
      "Person: Dana",
    ])
  })

  it("does not join two names across a line break", () => {
    expect(list("Yours,\nDana\nShould we go?")).toEqual(["Person: Dana"])
  })

  it("never returns a password, only where it stands", () => {
    const text = "The password is Maple7Lantern ok"
    expect(find(text)).toEqual([
      {
        n: 0,
        kind: "secret",
        type: "Detail",
        value: "",
        spans: [{ from: 16, to: 29 }],
        at: 0,
      },
    ])
  })

  it.each([
    [
      "The password is Maple7Lantern.\nThanks\nI typed Maple7Lantern before my surgery and it failed.",
      "Maple7Lantern",
    ],
    [
      "The password is Maple7Lantern. Thanks. Maple7Lantern did not work",
      "Maple7Lantern",
    ],
    ["password:Tr0ub4dor&3,#! ok", "#!"],
    ["password: \u201Clantern moss\u201D ok", "moss"],
    ["pass: lantern ok", "lantern"],
    ["pw: Maple7Lantern ok", "7Lantern"],
    ["Username dana password hunter ok", "hunter"],
    ["The passphrase is correct horse battery staple\nok", "staple"],
    ["The password is correct horse", "correct"],
    ["My surgery portal, DB_PASSWORD=lanternmoss, is slow.", "lanternmoss"],
    ["My surgery portal password will be lanternmoss.", "lanternmoss"],
    [
      `Open https://${["dana", "lanternmoss"].join(":")}@yard.example/x now`,
      "lanternmoss",
    ],
  ])("hides a password whole and wherever it is repeated: %s", (text, part) => {
    const found = find(text)
    expect(cleanText(text, found, "WXV", (one) => one.at === 0)).not.toContain(
      part
    )
    expect(JSON.stringify(found)).not.toContain(part)
  })

  it("cuts a password out of a sensitive sentence it is part of", () => {
    const [sentence] = find(
      "My surgery portal password is Maple7Lantern today."
    )
    expect(sentence?.type).toBe("Private sentence")
    expect(sentence?.value).toBe(
      "My surgery portal password is (password removed) today"
    )
  })

  it("keeps an amount whole in a text that also holds a password", () => {
    expect(list("The password is Maple7Lantern.\nI owe $4,200?")).toEqual([
      "Detail: ",
      "Amount: $4,200",
    ])
  })

  it("keeps what is left of a detail when a surer one takes part of it", () => {
    expect(list("I like Harbor Dana Yachts", { words: ["Dana"] })).toEqual([
      "Company: Harbor",
      "Detail: Dana",
      "Company: Yachts",
    ])
  })

  it("takes names from the Mac's index and model, in any case", () => {
    expect(
      list("ask robin about northwind in porto", {
        names: [
          { type: "Person", value: "Robin" },
          { type: "Company", value: "Northwind" },
          { type: "Place", value: "Porto" },
          { type: "Person", value: "Nobody" },
        ],
      })
    ).toEqual(["Person: robin", "Company: northwind", "Place: porto"])
  })

  it("finds a name whatever its accents, apostrophes and case", () => {
    const names = ["Jose Alvarez", "O'Brien", "Rene\u0301e"].map((value) => ({
      type: "Person" as const,
      value,
    }))
    expect(
      list("i saw jos\u00E9 \u00E1lvarez, o\u2019brien and ren\u00E9e there", {
        names,
      })
    ).toEqual([
      "Person: jos\u00E9 \u00E1lvarez",
      "Person: o\u2019brien",
      "Person: ren\u00E9e",
    ])
  })

  it("hides the owner's word inside another only when it never stands alone", () => {
    expect(list("we met whitlocks there", { words: ["whitlock"] })).toEqual([
      "Detail: whitlock",
    ])
    expect(
      find("\u7530\u4E2D\u3055\u3093\u306F\u6765\u307E\u3059", {
        words: ["\u7530\u4E2D"],
      })[0]?.spans
    ).toEqual([{ from: 0, to: 2 }])
    expect(find("a boat, boats", { words: ["boat"] })[0]?.spans).toHaveLength(1)
  })

  it("hides a person everywhere at once, also after a word that comes before places", () => {
    for (const text of [
      "I met Dana Whitlock today. We sat near Dana.",
      "I think Robin Vale is in. I am staying at Robin Vale's house.",
      "I saw Dana. I stayed near Dana Whitlock last week.",
    ]) {
      const found = find(text)
      expect(found.filter((one) => one.type === "Place")).toEqual([])
      expect(cleanText(text, found, "WXV", (one) => one.at <= 500)).not.toMatch(
        /Dana|Robin/
      )
    }
  })

  it("does not take the start of a sentence for a part of a name", () => {
    for (const text of [
      "Told Dana about the boat. I think Dana will pay.",
      "Meeting Dana was good. I like Dana.",
      "Dana Point is nice. I asked Dana.",
    ])
      expect(find(text).at(-1)?.value).toBe("Dana")
  })

  it("takes the Mac's word for what a name is over a guess from the word before it", () => {
    const names = [{ type: "Company" as const, value: "Harbor Marina" }]
    expect(list("The slip at Harbor Marina is dry", { names })).toEqual([
      "Company: Harbor Marina",
    ])
  })

  it("hides the same words at once, whatever they were found as", () => {
    const found = find("Account 555-0142 is mine. Call 555-0142.")
    expect(new Set(found.map((one) => one.at)).size).toBe(1)
  })

  it("reads many names that are one name to it quickly", () => {
    const names = Array.from({ length: 400 }, (_, i) => ({
      type: "Person" as const,
      value: Array.from({ length: 12 }, (_word, k) =>
        "a\u00E1\u00E0\u00E2".charAt((i >> (2 * (k % 5))) & 3)
      ).join(" "),
    }))
    const started = performance.now()
    find("a ".repeat(20_000), { names })
    expect(performance.now() - started).toBeLessThan(3_000)
  })

  it("points into the text as it was written, look-alikes and hidden characters included", () => {
    const text = "\u200Bﬁne: pay ＄20 to D\u200Bana Whitlock"
    const shown = find(text).map(({ spans: [span] }) =>
      text.slice(span?.from, span?.to)
    )
    expect(shown).toEqual(["＄20", "D\u200Bana Whitlock"])
  })

  it.each([
    ["Subject: Your sign-in code\nFrom: Site\n\n482913", ["482913"]],
    ["Your sign-in code\n482913", ["482913"]],
    [
      "FYI\n> Subject: Your sign-in code\n> From: Site\n>\n> 482913",
      ["482913"],
    ],
    [
      "Subject: Re: lunch\n\nSee below\n\nSubject: Your sign-in code\n\n482913",
      ["482913"],
    ],
    [
      "Subject: Your sign-in code\r\n\r\nHello,\r\n482 913\r\nCall 555-201-3344",
      ["482 913"],
    ],
    [
      "Subject: Your code\n\n482913\n\nType 482913 on the site.",
      ["482913", "482913"],
    ],
    [
      "Subject: Your security code\n\n482913\n\nSite Inc\n1420 Harbor Road\nPortland, OR 97201",
      ["482913"],
    ],
    ["Subject: velvetorchard\n\nThat is the wifi password.", ["velvetorchard"]],
    ["velvetorchard\nThat is the wifi password.", ["velvetorchard"]],
    [
      "Subject: Wifi password\nvelvetorchard\n\nSee you Friday",
      ["velvetorchard"],
    ],
    [
      "Wifi password\n\nHi Dana,\nvelvetorchard\nThanks\nMarina",
      ["velvetorchard"],
    ],
    ["Subject: Wifi password\n\nMaple7Lantern", ["Maple7Lantern"]],
    [
      "Subject: Wifi password\n\ncorrect horse battery staple",
      ["correct horse battery staple"],
    ],
    ["Subject: Your Acme code\nFrom: Acme\n\nHi Dana,\n\n4829", ["4829"]],
    ["Subject: Your OTP code\n\nHello,\n\n482913", ["482913"]],
    ["Sign in code\n\nHello,\n\n482913", ["482913"]],
    ["PIN for the lockbox\n4829", ["4829"]],
    ["*Subject:* Your sign-in code\n*From:* Site\n\n482913", ["482913"]],
    ["Subject: Your sign-in code\n\nHello,\n\n4 8 2 9 1 3", ["4 8 2 9 1 3"]],
    ["Subject: Your sign-in code\n\nHello,\n\n482\u00a0913", ["482\u00a0913"]],
    [
      "Subject: Hello\n\nSubject: Your code\n\nAccount verification code\n482913",
      ["482913"],
    ],
    ["Subject: Your Acme code\n\nGX7K-22PL", ["GX7K-22PL"]],
    [
      "Subject: Wifi password\n\nGuest network\nMaple7Lantern",
      ["Maple7Lantern"],
    ],
    ["Subject: Your door code\n\nApartment door\n4829", ["4829"]],
    ["Subject: Your door code\n\nAddress: Harbor Road\n\n4829", ["4829"]],
    ["Subject: Maple7Lantern\n\nPassword\n\nDana", ["Maple7Lantern"]],
    ["Subject: Your verification code for Discount Tire\n\n482913", ["482913"]],
    ["Acme two-factor code\n\nHello,\n\n482913", ["482913"]],
    [
      "Subject: Your confirmation code\n\nHMXK48\n\nSeat\n14A\n\nTerminal\nT2",
      ["HMXK48"],
    ],
    [
      "Subject: Your sign-in code\n\nHi Dana,\n\n482 913\n\nType 482913, 482-913 or 482 913 in the app.",
      ["482 913", "482913", "482-913", "482 913"],
    ],
    [
      "Subject: Your sign-in code\n\nHi Dana,\n\n482913\n\nOrder 482914, call 555-482-9131",
      ["482913"],
    ],
    ["Subject: Lunch\n\nRoom 482913", []],
    ["facebook\npassword\n\nmaple7lantern", ["maple7lantern"]],
    ["Subject: Wifi password\n\nplease send when ready", []],
    ["Subject: Your access code\n\nReservation\nHMXK4829QT", []],
    ["Subject: Your access code\n\nUnit\n4120", []],
    ["Password manager options\n\nBitwarden\n1Password", []],
    [
      "Subject: Your new password\n\nIt is in the picture.\n[image001.png]\nstatement_2026.pdf",
      [],
    ],
    ["Subject: Your code for 20% off\n\nHi Dana,\n\nWELCOME20", []],
    ["Subject: Your area code\n\n4155", []],
    ["Subject: Order 482913\n\nIt has left the yard.", []],
    [
      "Subject: login page\n\nsounds good to me\nmy cell is 555-201-3344 and the order is 48213377",
      [],
    ],
    [
      "Subject: Your password was changed\n\nHi Dana,\ncall 555-201-3344.\nMarina\nThe Marina team",
      [],
    ],
    [
      "Subject: Re: wifi password\n\nDana,\n\nIt works now. Dana, are you coming on Friday?",
      [],
    ],
    [
      "Subject: Re: wifi password\n\nThanks!\n\nSee you Friday. Thanks again",
      [],
    ],
    ["Subject: Re: wifi password\n\nsounds good to me", []],
    [
      "Subject: Code of conduct\n\nThe new text is here. It starts December 30, 2026, in room 4120",
      [],
    ],
    ["Subject: Reset password\n\nplease send me the new one", []],
    ["Wifi password\n\nask marina at the front desk", []],
    ["Passwords to change\nfacebook\ninstagram\noffice365", []],
    ["Wifi password\n\nalexandra", []],
    ["Subject: Your new password\n\nUsername\njsmith82", []],
    ["Subject: Your confirmation code\n\nFlight\nAA12345", []],
    ["Subject: Door code\n\nMove in\n25 12 2026\n91 23 45 67", []],
    ["Subject: Your code\n\nTicket\n4482910\n\nCopyright\n2026", []],
    ["Subject: Secret Santa list\n\nThe budget is $30. Order 48213377", []],
  ])("hides a code that only its title gives away: %j", (text, secrets) => {
    const details = find(text)
    const hidden = details
      .filter(({ kind }) => kind === "secret")
      .flatMap(({ spans }) => spans.map(({ from, to }) => text.slice(from, to)))
    expect(hidden).toEqual(secrets)
    for (const secret of secrets)
      expect(JSON.stringify(details.map(({ value }) => value))).not.toContain(
        secret
      )
  })

  it("hides what one of the owner's own patterns finds", () => {
    const text = "We met at noon. Project heron slipped again."
    expect(find(text)).toEqual([])
    expect(
      find(text, { flags: ["project heron"] }).map(({ kind, value }) => [
        kind,
        value,
      ])
    ).toEqual([["sensitive", "Project heron slipped again"]])
  })

  it("finds a known name in small letters, and what is stuck to it", () => {
    const names = [
      { type: "Person" as const, value: "Dana Whitlock" },
      { type: "Person" as const, value: "Will Marks" },
      { type: "Company" as const, value: "Bank of America" },
    ]
    expect(
      list("danas boat, danawhitlock said. ask dana, then Whitlock", { names })
    ).toEqual([
      "Person: danas",
      "Person: danawhitlock",
      "Person: dana",
      "Person: Whitlock",
    ])
    expect(list("dana's boat", { names })).toEqual(["Person: dana"])
    expect(
      list("the bank of the river marks it. i will be there", { names })
    ).toEqual([])
    const jean = [{ type: "Person" as const, value: "Jean D. van Holt" }]
    expect(list("my jeans, vitamin D. Van is in", { names: jean })).toEqual([])
    const holt = [{ type: "Person" as const, value: "Dana Holtgrave" }]
    expect(
      list("Subject: my password\n\nit works\n\nholtgrave", { names: holt })
    ).toEqual([])
  })

  it("calls a handle a person", () => {
    expect(list("Write to @danaw today")[0]).toBe("Person: danaw")
  })

  it("keeps the numbers a text already has when a new detail comes first", () => {
    const first = find("Pay $20 to Dana Whitlock")
    const again = find("Pay $20 to Dana Whitlock", {
      words: ["pay"],
      numbered: first,
    })
    expect(again.map(({ n, value }) => [n, value])).toEqual([
      [3, "Pay"],
      [1, "$20"],
      [2, "Dana Whitlock"],
    ])
  })

  it("puts the kinds on the dial in order and each detail in its own place", () => {
    const text =
      "Dana Whitlock had surgery. Call 555-0142 or 555-0143 about account 4471 2290, $20, Friday."
    expect(find(text).map(({ kind, at }) => [kind, at])).toEqual([
      ["sensitive", 200],
      ["people", 500],
      ["contact", 250],
      ["contact", 300],
      ["numbers", 100],
      ["amounts", 400],
      ["when", CLEAN_DIAL_MAX],
    ])
  })

  it("reads names that share their words once", () => {
    const names = Array.from({ length: 400 }, (_, i) => ({
      type: "Person" as const,
      value: `Dana Dana Dana Q${String(i)}`,
    }))
    const started = performance.now()
    find("dana ".repeat(7_000), { names })
    expect(performance.now() - started).toBeLessThan(3_000)
  })

  it.each([
    [
      "distinct names",
      Array.from(
        { length: 6_000 },
        (_, i) =>
          `A${"abcdefghij"[i % 10] ?? ""}${"klmnopqrst"[Math.floor(i / 10) % 10] ?? ""}${"uvwxyzabcd"[Math.floor(i / 100) % 10] ?? ""}${"efghijklmn"[Math.floor(i / 1000)] ?? ""}`
      ).join(" "),
    ],
    ["dots", ".".repeat(40_000)],
    ["question marks and spaces", "? ".repeat(20_000)],
    ["one long link", `https://${"a".repeat(39_990)}`],
    ["single letters", "a ".repeat(20_000)],
    ["passwords", "password ".repeat(4_400)],
    ["surgery sentences", "surgery. ".repeat(4_400)],
    ["digits", "1".repeat(40_000)],
    ["digits and dashes", "A1-".repeat(13_000)],
    ["at signs", "a@".repeat(20_000)],
    ["subjects", "Subject: code\n\n1234\n".repeat(1_900)],
    ["old line ends", "\r".repeat(39_990)],
    ["line ends of other systems", `${"x\u2028".repeat(20_000)}`],
    [
      "empty lines of other systems",
      `x\nSubject: code${"\u2028".repeat(39_000)}`,
    ],
    ["codes under a title", `Your code\n${"4821 ".repeat(7_900)}`],
    [
      "different codes under a title",
      `Your code\n${Array.from({ length: 5_700 }, (_, i) => String(100_000 + i * 7)).join("\n")}`,
    ],
    [
      "empty lines under a word for a password",
      `x\npassword${"\n".repeat(39_980)}x`,
    ],
    ["single digits under a code", `Your code\n482913\n${"4 ".repeat(19_900)}`],
    ["quoted lines", "> > >\n".repeat(6_600)],
    ["empty headers", `Subject: a${"\n ".repeat(20_000)}`],
    ["one name of many words", "A-".repeat(20_000)],
    ["apostrophes", "AB'".repeat(13_333)],
    ["keys cut by signs that do not show", "sk-\u200B".repeat(10_000)],
  ])("answers forty thousand characters quickly: %s", (_, text) => {
    const names = Array.from({ length: 400 }, (_name, i) => ({
      type: "Person" as const,
      value: `a a a a a a a ${String(i)}`,
    }))
    const started = performance.now()
    find(text, { names })
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})
