import { describe, expect, test } from "vitest"
import { BODY_PREFIX, capText, replyText, visibleText } from "./reply-text"

const NEW = "Tuesday works for me.\n\nCould you book the small room?"
const OLD = "Shall we meet about the garden plan?"

describe("replyText leaves out the mail a reply quotes", () => {
  test.each<[string, string]>([
    [
      "Gmail, with the attribution on one line",
      `On Thu, Dec 3, 2026 at 8:00 AM Ada Quill <ada@example.com> wrote:\n\n> ${OLD}\n>\n> Ada`,
    ],
    [
      "Gmail, with the attribution wrapped",
      `On Thu, Dec 3, 2026 at 8:00 AM Ada Quill de la Somewhere <\nada.quill@example.com>\nwrote:\n\n> ${OLD}`,
    ],
    [
      "an attribution over a quote that is not marked",
      `On Dec 3, 2026, at 8:00, Ada Quill wrote:\n\n${OLD}\nAda`,
    ],
    [
      "German",
      `Am Do., 3. Dez. 2026 um 08:00 Uhr schrieb Ada Quill <\nada@example.com>:\n\n${OLD}`,
    ],
    [
      "German, with the date after the verb",
      `Ada Quill <ada@example.com> schrieb am 03.12.2026 um 08:00:\n${OLD}`,
    ],
    [
      "French, with a narrow space before the colon",
      `Le jeu. 3 déc. 2026 à 08:00, Ada Quill <ada@example.com> a\nécrit\u202f:\n\n${OLD}`,
    ],
    [
      "Spanish",
      `El jue, 3 dic 2026 a las 8:00, Ada Quill (<ada@example.com>) escribió:\n\n${OLD}`,
    ],
    [
      "Portuguese",
      `Em qui., 3 de dez. de 2026 às 08:00, Ada Quill <ada@example.com>\nescreveu:\n\n${OLD}`,
    ],
    [
      "Italian",
      `Il giorno gio 3 dic 2026 alle ore 08:00 Ada Quill <ada@example.com>\nha scritto:\n\n${OLD}`,
    ],
    [
      "Dutch",
      `Op do 3 dec 2026 om 08:00 schreef Ada Quill <ada@example.com>:\n\n${OLD}`,
    ],
    [
      "a date and an address only",
      `2026-12-03 8:00 GMT+01:00 Ada Quill <ada@example.com>:\n${OLD}`,
    ],
    ["a name only, over a marked quote", `Ada Quill wrote:\n> ${OLD}`],
    [
      "Outlook's original message line",
      `-----Original Message-----\nFrom: Ada Quill\n${OLD}`,
    ],
    [
      "the same line in French, with a typographic apostrophe",
      `-------- Message d’origine --------\n${OLD}`,
    ],
    [
      "Outlook's header block",
      `From: Ada Quill <ada@example.com>\nSent: Thursday, December 3, 2026 8:00 AM\nTo: Bram Oster <bram@example.com>\nSubject: Garden plan\n\n${OLD}`,
    ],
    [
      "a German header block in bold with blank lines and wrapped recipients",
      `*Von:* Ada Quill\n\n*Gesendet:* Donnerstag, 3. Dezember 2026\n*An:* Bram Oster;\n  Cleo Varn;\n  Dov Pellam\n*Betreff:* Garten\n\n${OLD}`,
    ],
    [
      "Notes, with a name and a date after it",
      `Owner/Garden wrote on 12/21/2026 08:00:00 AM:\n\n${OLD}`,
    ],
    [
      "the same, wrapped in the date",
      `Owner Quill/Garden/Org wrote on Monday, 21 December 2026\nat 8:00 AM Eastern Standard Time:\n${OLD}`,
    ],
    ["a day alone", `On Monday, Owner wrote:\n\n${OLD}`],
    ["a day alone in German", `Am Montag schrieb Ada Quill:\n\n${OLD}`],
    [
      "AOL",
      `In a message dated 12/21/2026 8:00:00 AM Eastern Standard Time,\nowner@example.com writes:\n\n${OLD}`,
    ],
    [
      "AOL, with a name",
      `In a message dated 12/21/2026 8:00:00 AM, Ada Quill writes:\n${OLD}`,
    ],
    [
      "Swedish",
      `Den mån 21 dec. 2026 kl 08:00 skrev Ada Quill <\nada@example.com>:\n\n${OLD}`,
    ],
    [
      "Swedish, from a phone",
      `21 dec. 2026 kl. 08:00 skrev Ada <ada@example.com>:\n${OLD}`,
    ],
    [
      "Norwegian",
      `man. 21. des. 2026 kl. 08:00 skrev Ada Quill <\nada@example.com>:\n\n${OLD}`,
    ],
    [
      "Polish",
      `pon., 21 gru 2026 o 08:00 Ada Quill <ada@example.com>\nnapisał(a):\n\n${OLD}`,
    ],
    [
      "Polish, with a day",
      `W dniu 21.12.2026 o 08:00, Ada Quill pisze:\n${OLD}`,
    ],
    ["Polish, of a woman", `Dnia 21 grudnia 2026 Ada Quill napisała:\n${OLD}`],
    [
      "a header block without a subject",
      `From: Ada Quill\nSent: Monday, December 21, 2026 8:00 AM\nTo: Bram Oster\n\n${OLD}`,
    ],
    [
      "one that names an address",
      `From: Ada Quill <ada@example.com>\nDate: Monday\nTo: Bram\n\n${OLD}`,
    ],
    [
      "a Swedish header block",
      `Från: Ada Quill\nSkickat: den 21 december 2026 08:00\nTill: Bram Oster\nÄmne: Odling\n\n${OLD}`,
    ],
    [
      "a Polish header block",
      `Od: Ada Quill\nWysłano: poniedziałek, 21 grudnia 2026 08:00\nDo: Bram Oster\nTemat: Ogród\n\n${OLD}`,
    ],
    ["a rule of underscores", `${"_".repeat(32)}\n${OLD}`],
    ["a forwarded mail", `Begin forwarded message:\n\n${OLD}`],
  ])("%s", (_, quoted) => {
    expect(replyText(`${NEW}\n\n${quoted}`)).toEqual({ text: NEW, cut: false })
  })

  test.each([
    "Sent from my iPhone",
    "Get Outlook for iOS",
    "Von meinem iPhone gesendet",
    "Envoyé de mon iPhone",
    "Enviado desde mi iPhone",
    "Inviato da iPhone",
    "Skickat från min iPhone",
    "Wysłane z iPhone",
  ])("and the line a device adds: %s", (line) => {
    expect(replyText(`${NEW}\n\n${line}\n\n> ${OLD}`).text).toBe(NEW)
  })

  test("keeps answers written between marked lines, and drops the lines", () => {
    expect(
      replyText(
        "On Dec 3, 2026, Ada wrote:\n> Which day?\n\nTuesday.\n\n> And where?\n>> an older line\nThe small room.\n"
      )
    ).toEqual({ text: "Tuesday.\n\nThe small room.", cut: false })
  })

  test("keeps a sentence that runs into the attribution below it", () => {
    expect(
      replyText(
        `On 3 points I agree.\nOn Dec 3, 2026, Ada Quill wrote:\n> ${OLD}`
      ).text
    ).toBe("On 3 points I agree.")
  })

  test("returns nothing, and says so, when all of it is quoted", () => {
    expect(replyText(`> ${OLD}\n> Ada`)).toEqual({ text: "", cut: false })
    // The answer may stand below the old text, where nothing sets it apart.
    expect(
      replyText(`-----Original Message-----\n${OLD}\nTuesday works.`)
    ).toEqual({ text: "", cut: true })
  })
})

describe("replyText keeps what only looks like a quote", () => {
  test.each([
    "From: the bakery\nI got two loaves.",
    "From: Exampleton\nTo: Sampleville\nDate: 3 December",
    "Subject: to change, as agreed.\n\nSee you there.",
    "On the 3rd Ada wrote: we should wait. I agree.",
    "As my father wrote:\nnever plant before May.",
    "On Monday my father wrote:\nnever plant before May.",
    "On Monday Ada wrote that the plot is ours:\nwe can dig.",
    "On Monday, Ada wrote to the council and they said:\ncome in May.",
    "Ada wrote on 12/21/2026 that the plot is ours.\nNext:\nthe shed.",
    "As Ada wrote on 12/21/2026:\nnever plant before May.",
    "I wrote on 12/21/2026:\nnever plant before May.",
    "Ada wrote on 3 boards:\nplot, shed and gate.",
    "Monday 8:30 suits me.\nAda wrote:\nso does Tuesday.",
    "She wrote down the date, 12/21/2026, and the time: 8:00.",
    "Ada writes: we should wait. I agree.",
    "From: the shed\nTo: the plot\nSent: two bags of soil",
    "Sent from the office by courier, it arrives on Friday.",
    "Here is the list\n---\nplates\ncups",
    "Name ____\nDate ____",
  ])("%s", (body) => {
    expect(replyText(body)).toEqual({ text: body, cut: false })
  })
})

describe("replyText cleans the text", () => {
  test("removes controls, bidi overrides, hidden characters and half pairs", () => {
    expect(
      replyText(
        "a\u0000b\u202ec\u200bd\u{e0041}e\ufe0ff\u{e0101}g\ud800h\u001b[2J\ti"
      ).text
    ).toBe("abcdefgh[2J\ti")
  })

  test("uses one kind of line break and no long run of blanks", () => {
    expect(
      replyText(`a\r\nb\rc\u2028d\n \n\t\n\n\ne${" ".repeat(500)}f`).text
    ).toBe(`a\nb\nc\nd\n\ne${" ".repeat(8)}f`)
  })

  test("a hidden character does not hide the head of a quote", () => {
    expect(
      replyText(`${NEW}\n-----Orig\u200binal Message-----\n${OLD}`).text
    ).toBe(NEW)
  })
})

describe("replyText is bounded", () => {
  test("cuts at 6000 without splitting a character, and says so", () => {
    expect(replyText("x".repeat(6000))).toEqual({
      text: "x".repeat(6000),
      cut: false,
    })
    expect(replyText(`${"x".repeat(5999)}\u{1f33f} and more`)).toEqual({
      text: "x".repeat(5999),
      cut: true,
    })
  })

  test("says that it did not read to the end of a long body", () => {
    const quoted = `> ${"q".repeat(98)}\n`.repeat(BODY_PREFIX / 100)
    expect(replyText(`${NEW}\n${quoted}and an answer below`)).toEqual({
      text: NEW,
      cut: true,
    })
  })

  const MB5 = 5_000_000
  test.each<[string, string]>([
    ["one line", "a".repeat(MB5)],
    ["blank lines", "\n".repeat(MB5)],
    ["spaces", `x${" ".repeat(MB5)}y`],
    ["line starts of an attribution", "on 3 a@b.example\n".repeat(MB5 / 17)],
    [
      "attributions over blank lines",
      `on 3 a wrote:${"\n".repeat(50)}>\n`.repeat(MB5 / 65),
    ],
    ["header labels", "from:\n".repeat(MB5 / 6)],
    ["open brackets", "<".repeat(MB5)],
    ["dashes", "-".repeat(MB5)],
    ["colons", "on wrote:".repeat(MB5 / 9)],
    ["names over a date", "a wrote on 12/21/2026\n".repeat(MB5 / 22)],
    ["days", "on monday, a\n".repeat(MB5 / 13)],
    [
      "days with a time",
      `mon., 1 8:00 ${"a ".repeat(140)}\n`.repeat(MB5 / 294),
    ],
    ["many verbs", `on 3 ${" skrev(a)".repeat(30)}\n`.repeat(MB5 / 276)],
    ["header labels with addresses", "from: a@b\nsent: 3\n\n".repeat(MB5 / 19)],
  ])(
    "reads 5 MB of %s in well under a second",
    (_, body) => {
      const start = performance.now()
      const { text } = replyText(body)
      expect(performance.now() - start).toBeLessThan(1000)
      expect(text.length).toBeLessThanOrEqual(6000)
    },
    30_000
  )
})

test("capText keeps a text that fits", () => {
  expect(capText("ab", 2)).toBe("ab")
  expect(capText("abc", 2)).toBe("ab")
})

test("visibleText keeps line breaks and tabs", () => {
  expect(visibleText("a\r\n\tb\u0007")).toBe("a\n\tb")
})
