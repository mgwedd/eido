import { describe, expect, test } from "vitest"
import { checkReply } from "./check"
import type { StyleSample } from "./style"
import type { ThreadMail } from "./thread"

const letter = (sha256: string, body: string, from: string): ThreadMail => ({
  sha256,
  sourceRef: sha256,
  messageId: sha256,
  title: "Lease renewal",
  date: "2030-02-01T08:00:00.000Z",
  from,
  to: ["bram.oster@example.invalid"],
  body,
})
const MAILS = [
  letter(
    "sha-1",
    "The rent is 1,250.00 from Monday.",
    "cleo.varn@example.invalid"
  ),
  letter("sha-2", "Please answer by\n12 March.", "cleo.varn@example.invalid"),
]
const PROMPT = {
  refs: new Map(MAILS.map((mail, i) => [`m${String(i + 1)}`, mail])),
  shown: MAILS.map((mail) => mail.body).join("\n"),
}
const GOOD = {
  summary: ["Cleo wants an answer on the rent."],
  ask: { text: "An answer", cite: "m2" },
  deadline: { text: "answer by 12 March", cite: "m2" },
  options: [{ outcome: "Accept", body: "Yes, 1250 from Monday is fine." }],
}
const check = (over: object) =>
  checkReply(JSON.stringify({ ...GOOD, ...over }), PROMPT, MAILS, "Bram Oster")
const option = (body: string) => ({ options: [{ outcome: "Accept", body }] })

describe("checkReply", () => {
  test("keeps a reply that holds to the thread, with its citations as documents", () => {
    expect(check({})).toEqual({
      ok: true,
      reply: {
        summary: ["Cleo wants an answer on the rent."],
        ask: { text: "An answer", documentId: "sha-2" },
        deadline: { text: "answer by 12 March", documentId: "sha-2" },
        options: [
          {
            outcome: "Accept",
            body: "Yes, 1250 from Monday is fine.",
            gaps: [],
          },
        ],
      },
    })
  })

  test("lists the gaps the owner must fill, and does not hold them to the thread", () => {
    const checked = check(option("I can come on [[ a day before 30 June ]]."))
    expect(checked.ok && checked.reply.options[0]?.gaps).toEqual([
      "a day before 30 June",
    ])
  })

  test("drops a deadline the cited mail does not state", () => {
    const checked = check({ deadline: { text: "by 12 March", cite: "m1" } })
    expect(checked.ok && checked.reply.deadline).toBeNull()
  })

  test("accepts an address that is in the thread", () => {
    expect(check(option("Write to cleo.varn@example.invalid.")).ok).toBe(true)
  })

  const four = ["One", "Two", "Three", "Four"].map((outcome) => ({
    outcome,
    body: `${outcome} is my answer.`,
  }))
  test.each<[string, object, string]>([
    ["more than three options", { options: four }, "not_one_to_three_options"],
    ["no option", { options: [] }, "not_one_to_three_options"],
    [
      "outcomes that differ only in case",
      {
        options: [
          { outcome: "Accept", body: "Yes." },
          { outcome: "accept.", body: "Gladly." },
        ],
      },
      "duplicate_outcomes",
    ],
    [
      "the same body twice",
      {
        options: [
          { outcome: "Accept", body: "Thank you." },
          { outcome: "Decline", body: "Thank  you." },
        ],
      },
      "duplicate_bodies",
    ],
    ["an empty body", option("  "), "empty_body"],
    [
      "an empty outcome",
      { options: [{ outcome: "", body: "Yes." }] },
      "empty_outcome",
    ],
    [
      "a citation outside the thread",
      { ask: { text: "An answer", cite: "m3" } },
      "citation_outside_the_thread",
    ],
    ["a citation with no ref", { ask: { text: "An answer" } }, "wrong_shape"],
    ["no summary", { summary: [] }, "summary_not_one_to_three_sentences"],
    ["a summary that runs on", { summary: ["x".repeat(501)] }, "text_too_long"],
    [
      "an ask that runs on",
      { ask: { text: "x".repeat(501), cite: "m1" } },
      "text_too_long",
    ],
    ["a body that runs on", option("x".repeat(4001)), "text_too_long"],
    ["an open gap", option("On [[ a day."), "broken_gap_marker"],
    ["a blank gap", option("On [[ ]]."), "broken_gap_marker"],
    [
      "a price from nowhere",
      option("I pay 1300."),
      "number_or_day_not_in_the_material",
    ],
    [
      "a day from nowhere",
      option("See you Friday."),
      "number_or_day_not_in_the_material",
    ],
    ["a link", option("See https://example.invalid/pay"), "link_in_body"],
    ["a bare link", option("See example.invalid/pay"), "link_in_body"],
    [
      "an address from nowhere",
      option("Write to dov.pellam@example.invalid"),
      "address_outside_the_thread",
    ],
  ])("refuses %s", (_name, over, failure) => {
    expect(check(over)).toEqual({ ok: false, failures: [failure] })
  })

  test.each([
    ["text that is not JSON", "{", "not_json"],
    ["JSON of another shape", '{"summary":"x"}', "wrong_shape"],
  ])("refuses %s", (_name, text, failure) => {
    expect(checkReply(text, PROMPT, MAILS, "")).toEqual({
      ok: false,
      failures: [failure],
    })
  })
})

describe("checkReply with examples of the owner's writing", () => {
  const foreign = (text: string, names: string[] = []): StyleSample => ({
    sha256: text,
    text,
    foreign: true,
    names,
  })
  const failures = (body: string, examples: readonly StyleSample[]) => {
    const checked = checkReply(
      JSON.stringify({ ...GOOD, ...option(body) }),
      { ...PROMPT, examples },
      MAILS,
      "Bram Oster"
    )
    return checked.ok ? [] : checked.failures
  }
  const NEWS =
    "Hi Dov, thanks for asking. We told Priya that the clinic found a small tumour, and Tomasz knows too. Marek is fine."

  test.each([
    ["word for word", "The clinic found a small tumour."],
    [
      "in other case and punctuation",
      "Sadly THE CLINIC - found: a small, benign one.",
    ],
    ["inside a gap", "I am late, [[the clinic found a small thing]]."],
  ])("refuses five words of a mail to someone else, %s", (_name, body) => {
    expect(failures(body, [foreign(NEWS)])).toEqual([
      "sentence_from_an_example",
    ])
  })

  test("lets four words pass, and what the thread or the person's own mail says", () => {
    expect(failures("They found a small tumour.", [foreign(NEWS)])).toEqual([])
    expect(
      failures("I know the rent is 1,250.00 from Monday.", [
        foreign("Hey, the rent is 1,250.00 from Monday, all is well."),
      ])
    ).toEqual([])
    expect(
      failures("The clinic found a small tumour.", [
        { ...foreign(NEWS), foreign: false },
      ])
    ).toEqual([])
  })

  test("takes a run that two examples share for the owner's own phrase", () => {
    const phrase = "let me know if you have any questions"
    const one = foreign(`All good here, ${phrase}.`)
    const body = `Yes, and ${phrase}.`
    expect(failures(body, [one])).toEqual(["sentence_from_an_example"])
    expect(
      failures(body, [one, foreign(`I am in. L${phrase.slice(1)}!`)])
    ).toEqual([])
  })

  test.each([
    ["the name of who it went to", "Dov says hello."],
    ["a name inside a sentence", "Priya says hello."],
    ["a name that opened one, inside another", "I asked Marek."],
    ["a name after a line that was wrapped", "Ilse says hello."],
  ])("refuses %s", (_name, body) => {
    const wrapped =
      "It went better than all of us had thought it would, says\nIlse, so that is that."
    expect(failures(body, [foreign(NEWS, ["dov"]), foreign(wrapped)])).toEqual([
      "name_from_an_example",
    ])
  })

  test("keeps the ordinary words a sentence, a greeting or a close begins with", () => {
    const sample = foreign(
      "Hi Dov, Sounds good to me. Happy to help.\nThanks again\n\nKind Regards"
    )
    for (const body of [
      "Hello Cleo, Happy to do that. Sounds fine.",
      "Hello Cleo,\n\nThat works. Many Thanks\n\nKind Regards,\nBram",
    ])
      expect(failures(body, [sample])).toEqual([])
    expect(failures("I said March.", [foreign("I said March too.")])).toEqual(
      []
    )
  })
})

describe("checkReply for a text", () => {
  const text = (body: string) =>
    checkReply(
      JSON.stringify({ ...GOOD, ...option(body) }),
      PROMPT,
      MAILS,
      "Bram Oster",
      "text"
    )

  test.each([
    "Yes, works for me",
    "Thanks, see you Monday",
    "Hi res photos are on the drive",
    "Sure!\nBring the keys please",
  ])("accepts %j", (body) => {
    expect(text(body).ok).toBe(true)
  })

  test.each([
    "Hi Cleo,\nYes, that works.",
    "Dear Cleo, yes.",
    "Hello! Yes, that works.",
    "Yes, that works.\nBest regards,\nBram",
    "Yes, that works. Kind regards",
    "Yes, that works.\nCheers,\nB",
    "Yes, that works.\nBram",
    "Yes, that works.\n- Bram Oster",
  ])("refuses the greeting or sign-off in %j", (body) => {
    expect(text(body)).toEqual({
      ok: false,
      failures: ["greeting_or_sign_off_in_a_text"],
    })
    expect(check(option(body)).ok).toBe(true)
  })

  test("refuses a text as long as a letter", () => {
    const long = "yes ".repeat(160)
    expect(text(long)).toEqual({ ok: false, failures: ["text_too_long"] })
    expect(check(option(long)).ok).toBe(true)
  })
})
