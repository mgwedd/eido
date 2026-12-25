import type { GateRoutine, GateRoutineStep } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import {
  GMAIL,
  mailFromRowan,
  rentEmail,
  routine,
} from "./routine-gate.test-support"
import { emailOf, todoOf, unsendable, wordsProblem } from "./words"

const email = (
  more: Partial<Extract<GateRoutineStep, { do: "email" }>> = {}
) => ({ ...rentEmail, to: [...rentEmail.to], ...more })

describe("the owner's words on a run", () => {
  it("are what the owner wrote, with the dates of that run", () => {
    expect(
      emailOf(
        email({ cc: ["Ada@LAKE.example"] }),
        { date: "2027-02-01" },
        GMAIL
      )
    ).toEqual({
      kind: "email.send",
      connector: "gmail",
      from: "owner@example.com",
      args: {
        to: ["rowan@hill.example"],
        cc: ["Ada@lake.example"],
        subject: "Rent for February 2027",
        body: "Hello Rowan,\n\nThe rent for February 2027 goes out on February 5, 2027.",
      },
    })
  })

  it("leaves out a Cc that names nobody, which no message could carry", () => {
    expect(
      emailOf(email({ cc: [] }), { date: "2027-02-01" }, GMAIL).args
    ).not.toHaveProperty("cc")
  })

  it("make a to-do due so many days after the run", () => {
    expect(
      todoOf(
        {
          do: "todo",
          title: " Pay {month} ",
          notes: "Bill is due {due}",
          dueInDays: 28,
        },
        { date: "2027-02-01", due: "2027-02-09" }
      )
    ).toEqual({
      kind: "things.add_todo",
      args: {
        title: "Pay February 2027",
        notes: "Bill is due February 9, 2027",
        deadline: "2027-03-01",
      },
    })
    expect(
      todoOf({ do: "todo", title: "Call" }, { date: "2027-02-01" }).args
    ).toEqual({ title: "Call" })
  })
})

describe("words that cannot be saved", () => {
  it("lets plain ones through, whatever the step", () => {
    expect(
      wordsProblem(
        routine(
          [
            email({ body: "Hallo Rowan 👋🏽\n\nGrüße" }),
            { do: "todo", title: "Call", notes: "One\ntwo" },
            { do: "ask", question: "What came in?" },
            { do: "write", request: "A note\nto Ada" },
            { do: "brief" },
          ],
          { when: mailFromRowan }
        )
      )
    ).toBe(undefined)
  })

  it.each<[string, Partial<GateRoutine>, string]>([
    [
      "an account eido has no way to send from",
      { steps: [email({ account: "drive" })] },
      "eido cannot send email from drive",
    ],
    [
      "a recipient with a name",
      { steps: [email({ to: ["Rowan <rowan@hill.example>"] })] },
      "each recipient must be one bare address such as name@example.com, not Rowan <rowan@hill.example>",
    ],
    [
      "a recipient with a character nobody sees, which is not repeated",
      { steps: [email({ to: ["rowan\u200B@hill.example"] })] },
      "each recipient must be one bare address such as name@example.com",
    ],
    [
      "one recipient twice",
      { steps: [email({ cc: ["ROWAN@hill.example"] })] },
      "an address is there twice",
    ],
    [
      "a subject on two lines",
      { steps: [email({ subject: "Rent\nBcc: mallory@evil.example" })] },
      "the subject must be one line of text",
    ],
    [
      "text pushed out of sight",
      { steps: [email({ body: `Hello${"\n".repeat(8)}and this` })] },
      "the email holds a long run of blank space",
    ],
    [
      "text that runs backwards",
      { steps: [{ do: "todo", title: "Call \u202Enawor" }] },
      "the title holds a tab, a control character or an invisible one; use plain text",
    ],
    [
      "notes with a zero-width space",
      { steps: [{ do: "todo", title: "Call", notes: "a\u200Bb" }] },
      "the note holds a tab, a control character or an invisible one; use plain text",
    ],
    [
      "a question with one",
      { steps: [{ do: "ask", question: "a\u200Bb" }] },
      "the question holds a tab, a control character or an invisible one; use plain text",
    ],
    [
      "a request with stacked marks",
      { steps: [{ do: "write", request: "a\u0300\u0301\u0302\u0303" }] },
      "the request holds stacked marks; use plain text",
    ],
    [
      "a title whose dates make it longer than a to-do takes",
      { steps: [{ do: "todo", title: "{date}".repeat(33) }] },
      "the to-do gets too long once its dates are filled in",
    ],
    [
      "a person nobody could tell from another",
      {
        when: {
          type: "mail",
          answers: false,
          people: { name: "Rowan\u200B", match: ["rowan@hill.example"] },
        },
      },
      "a person’s name holds a tab, a control character or an invisible one; use plain text",
    ],
    [
      "the same in how it ends",
      {
        ends: {
          type: "mail",
          people: { name: "Ro\nwan", match: ["rowan@hill.example"] },
        },
      },
      "a person’s name must be one line of text",
    ],
  ])("refuses %s", (_what, more, problem) => {
    expect(wordsProblem(routine([{ do: "todo", title: "Call" }], more))).toBe(
      `Note to the landlord: ${problem}`
    )
  })

  it("does not repeat a name that cannot be read", () => {
    expect(wordsProblem(routine([email()], { name: "Ren\u200Bt" }))).toBe(
      "the name holds a tab, a control character or an invisible one; use plain text"
    )
  })

  it("finds the email that would not be read as it was written", async () => {
    const good = routine([email()])
    // Mail software reads such a subject as something else than its letters.
    const coded = email({ subject: "=?utf-8?q?Rent?=" })
    const garbled = routine([coded], { name: "Coded" })
    expect(await unsendable([good])).toBe(undefined)
    expect(await unsendable([good, garbled])).toBe("Coded")
    const proton = { account: "proton-mail" } as const
    expect(await unsendable([routine([email(proton)])])).toBe(undefined)
    expect(await unsendable([routine([{ ...coded, ...proton }])])).toBe(
      "Note to the landlord"
    )
  })
})
