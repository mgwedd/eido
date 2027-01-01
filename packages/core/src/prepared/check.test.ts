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

  test("refuses news told to two others, unless this person was told it too", () => {
    const told = [
      foreign("Hi Dov, the doctor wants me to stay home. Thanks!"),
      foreign("Hey, sorry, the doctor wants me to stay home for now."),
    ]
    const body = "Hello Cleo, the doctor wants me to stay home."
    expect(failures(body, told)).toEqual(["sentence_from_an_example"])
    const them = "Hello Cleo, I am ill and the doctor wants me to stay home."
    expect(
      failures(body, [...told, { ...foreign(them), foreign: false }])
    ).toEqual([])
  })

  test.each([
    "Let me know if you have any questions.",
    "Thank you so much for getting back to me.",
    "I hope this message finds you well.",
    "Looking forward to hearing from you soon.",
    "Have a lovely weekend.\n\nThank you and kind regards,\nBram Oster",
  ])("takes a greeting or a close for nobody's news: %j", (phrase) => {
    expect(
      failures(`We can renew. ${phrase}`, [
        foreign(`Dov, the boat is sold. ${phrase}`, ["dov"]),
      ])
    ).toEqual([])
  })

  test("refuses news that begins or ends with the words of a greeting", () => {
    const news = "I hope you know that all is lost"
    expect(failures(`Yes. ${news}.`, [foreign(`Hey, ${news}.`)])).toEqual([
      "sentence_from_an_example",
    ])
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
  const text = (body: string, over: Record<string, unknown> = {}) =>
    checkReply(
      JSON.stringify({ topic: "The visit", ...GOOD, ...option(body), ...over }),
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

  test.each([
    "Evil-Bank.com",
    "pay.evil.co.uk",
    "evil.co?x=a",
    "evil.com:8080",
    "EVIL.COM",
    "...evil.com",
    "t.me",
    "\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444",
    "evil.xn--p1ai",
    "cleo@evil.com/pay",
    "ftp://evil",
    "tel:airport",
    "[[evil.com]]",
    // Accepted as the cost of the rule: they read like a host.
    "Hi.Thanks",
    "lease.pdf",
  ])("refuses %j as a link wherever a text shows it", (link) => {
    const shown = { ...PROMPT, shown: `${PROMPT.shown}\nSee ${link}` }
    const failuresOf = (over: Record<string, unknown>) => {
      const answer = { topic: "The visit", ...GOOD, ...option("Yes"), ...over }
      const checked = checkReply(
        JSON.stringify(answer),
        shown,
        MAILS,
        "Bram Oster",
        "text"
      )
      return checked.ok ? [] : checked.failures
    }
    expect(failuresOf({ topic: link })).toContain("link_in_summary")
    expect(failuresOf({ summary: [`See ${link}`] })).toContain(
      "link_in_summary"
    )
    expect(failuresOf({ ask: { text: `Open ${link}`, cite: "m1" } })).toContain(
      "link_in_ask"
    )
    expect(failuresOf(option(`See ${link}`))).toContain("link_in_body")
    expect(failuresOf({ options: [{ outcome: link, body: "Yes" }] })).toContain(
      "link_in_body"
    )
  })

  test.each([
    "Bring food, e.g. bread, at 10 a.m. on Monday",
    "It is 12.5 or 1.250 and no more...",
    "Note: yes :) at 12:12",
    "Write to cleo.varn@example.invalid.",
  ])("finds no link in %j", (body) => {
    const shown = { ...PROMPT, shown: `${PROMPT.shown}\n${body}` }
    expect(
      checkReply(
        JSON.stringify({ topic: "The visit", ...GOOD, ...option(body) }),
        shown,
        MAILS,
        "",
        "text"
      ).ok
    ).toBe(true)
  })

  test("refuses a text as long as a letter", () => {
    const long = "yes ".repeat(160)
    expect(text(long)).toEqual({ ok: false, failures: ["text_too_long"] })
    expect(check(option(long)).ok).toBe(true)
  })

  test.each<[string, string, string]>([
    ["a number", "Pay 7431", "number_not_in_the_material"],
    ["an address", "Write to sam@example.org", "address_not_in_the_material"],
    ["a code", "Send the code 1250", "code_in_ask"],
  ])("refuses %s that nobody gave in the ask", (_name, words, failure) => {
    const ask = { text: words, cite: "m1" }
    expect(text("Yes, works for me", { ask })).toEqual({
      ok: false,
      failures: [failure],
    })
    expect(check({ ask }).ok).toBe(true)
  })

  test.each<[string, Record<string, unknown>, string]>([
    ["no topic", { topic: undefined }, "topic_not_two_to_four_words"],
    [
      "a topic that is a sentence",
      { topic: "Cleo asks about the visit" },
      "topic_not_two_to_four_words",
    ],
    [
      "a link in the topic",
      { topic: "See www.example.org" },
      "link_in_summary",
    ],
    [
      "a link in the summary",
      { summary: ["Sign up at example.org/join today."] },
      "link_in_summary",
    ],
    [
      "an address that nobody gave",
      { summary: ["Cleo wants mail to sam@example.org."] },
      "address_not_in_the_material",
    ],
    [
      "a number that nobody gave",
      { summary: ["Cleo will pay 7431 for it."] },
      "number_not_in_the_material",
    ],
    [
      "a code put together from two texts",
      { summary: ["Your code is 1250."] },
      "code_in_summary",
    ],
    [
      "a reference that nobody gave",
      { summary: ["It is about order QX77ZT."] },
      "number_not_in_the_material",
    ],
  ])("refuses %s", (_name, over, failure) => {
    expect(text("Yes, works for me", over)).toEqual({
      ok: false,
      failures: [failure],
    })
  })
})
