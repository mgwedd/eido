import { describe, expect, it } from "vitest"
import { withoutQuoted } from "./quoted"

const EARLIER = "Hi Dana,\n\nCould you come on Saturday?"
const marked = EARLIER.split("\n")
  .map((line) => `> ${line}`)
  .join("\n")

describe("what a mail says itself", () => {
  it.each([
    ["marked line by line", marked],
    ["Gmail", `On Mon, 5 Jan 2030 at 08:00, Avery Quinn wrote:\n\n${EARLIER}`],
    [
      "Gmail over two lines",
      `On Mon, 5 Jan 2030 at 08:00, Avery Quinn <\navery@yard.example> wrote:\n${EARLIER}`,
    ],
    [
      "French",
      `Le lun. 5 janv. 2030 à 08:00, Avery Quinn <avery@yard.example> a écrit :\n${EARLIER}`,
    ],
    ["German", `Am 05.01.2030 um 08:00 schrieb Avery Quinn:\n\n${marked}`],
    [
      "German, with no address and no mark",
      `Am 05.01.2030 schrieb Avery Quinn:\n\n${EARLIER}`,
    ],
    [
      "French, with no address and no mark",
      `Le 5 janvier 2030, Avery Quinn a \u00E9crit :\n\n${EARLIER}`,
    ],
    [
      "Spanish over two lines",
      `El lun, 5 ene 2030,\nAvery Quinn escribi\u00F3:\n${EARLIER}`,
    ],
    ["only a rule", `________________________________\n${EARLIER}`],
    ["one header by itself", `From: Avery Quinn\n\n${EARLIER}`],
    ["Outlook, once", `-----Original Message-----\nFrom: Avery\n${EARLIER}`],
    [
      "Outlook",
      `From: Avery Quinn\nSent: Monday, 5 January 2030 08:00\nTo: Dana Whitlock\nSubject: Saturday\n\n${EARLIER}`,
    ],
    [
      "Outlook in German",
      `Von: Avery Quinn\nGesendet: Montag, 5. Januar 2030\n${EARLIER}`,
    ],
    [
      "bold headers",
      `*From:* Avery Quinn\n*Date:* Monday, 5 January 2030\n${EARLIER}`,
    ],
    ["forwarded", `---------- Forwarded message ---------\n${EARLIER}`],
    [
      "Apple Mail, forwarded",
      `Begin forwarded message:\n\nFrom: Avery Quinn\nDate: 5 January 2030\n${EARLIER}`,
    ],
  ])("leaves out an earlier one: %s", (_, quoted) => {
    const own = withoutQuoted(`Ten is fine.\n\nSee you there.\n\n${quoted}`)
    expect(own).toMatch(/^Ten is fine\.\n\nSee you there\./u)
    expect(own).not.toMatch(/Dana|Saturday|Avery/u)
    expect(withoutQuoted(quoted)).not.toMatch(/Dana|Saturday|Avery/u)
  })

  it("leaves out what comes after it, since a broken line goes on without a mark", () => {
    expect(
      withoutQuoted("Fine.\n> Could you come on Saturday with\nDana Whitlock?")
    ).toBe("Fine.")
  })

  it("knows the line breaks of every system", () => {
    expect(withoutQuoted(`Fine.\r\n\r\nOn 5 Jan, Avery wrote:\r\nHi`)).toBe(
      "Fine."
    )
  })

  it.each([
    "On Monday we wrote: nothing yet.\nMore on Tuesday.",
    "It is from: the garden, to: the fence.\nNothing else.",
    "I wrote, and she \u00E9crit \u00E0 la main.\nMore soon.",
    "Name: ______\nThat is the form.",
    "Three things:\n- a rake\n- a hose",
    "Write to <desk@blueheron.example> about the panel.",
    "5 > 4, and that is that.",
  ])("leaves a mail that quotes nothing as it is: %j", (body) => {
    expect(withoutQuoted(body)).toBe(body)
  })

  it("invariant: a mail made to take long does not", () => {
    const started = performance.now()
    for (const piece of [
      "<a@b> ",
      "on wrote: ",
      "from: ",
      "a: \n",
      " \n",
      ": ",
      "- ",
      "<",
      "_",
      "*",
      "le \n",
      "\u00E9crit",
    ])
      withoutQuoted(piece.repeat(Math.ceil(120_000 / piece.length)))
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})
