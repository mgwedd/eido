import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { routinesProblem, validateGateRoutine } from "@eido/schemas"
import { fakeModel } from "../access/access.test-support"
import type { FakeModel } from "../access/access.test-support"
import { recordSentMail } from "../connectors/mail/sent"
import { sha } from "../context/context.test-support"
import { ingestBatch } from "../index/ingest"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { draftRoutine } from "./draft"
import type { DraftDeps } from "./draft"
import { createAddressBook } from "./people"
import {
  EVE,
  NEW_YORK,
  OWNER,
  ROWAN,
  reached,
  receive,
} from "./routines.test-support"

const GMAIL = { connector: "gmail", label: "Gmail" }
const PROTON = { connector: "proton-mail", label: "Proton Mail" }
const signal = new AbortController().signal

const MONTHLY_FORM = {
  routine: true,
  name: "Rent note",
  when: {
    type: "time",
    time: "09:00",
    repeat: { every: "month", day: 1, step: 1 },
  },
  steps: [
    {
      do: "email",
      to: ["Rowan Hill"],
      subject: "Rent for {month}",
      body: "Hello Rowan,\n\nThe rent goes out on {next 5}.\n\nAda",
    },
  ],
  alert: true,
  ends: { type: "never" },
}
const TODO_FORM = {
  ...MONTHLY_FORM,
  steps: [{ do: "todo", title: "Water the plants" }],
}
const SENTENCE =
  "Every month on the 1st at 9 email Rowan Hill that the rent goes out on the 5th"

const filling = (...forms: unknown[]): FakeModel => {
  let turn = 0
  return fakeModel({
    reply: () => {
      const form = forms[Math.min(turn, forms.length - 1)]
      turn += 1
      return typeof form === "string" ? form : JSON.stringify(form)
    },
  })
}

const draft = (
  sentence: string,
  model: FakeModel,
  over: Partial<DraftDeps> = {}
) =>
  draftRoutine(
    sentence,
    {
      model: reached(model),
      addressesOf: (name) => (name === "Rowan Hill" ? [ROWAN] : []),
      accounts: () => Promise.resolve([GMAIL]),
      ownerName: "Ada Quill",
      timezone: NEW_YORK,
      now: () => new Date("2027-02-10T17:00:00.000Z"),
      ...over,
    },
    signal
  )

describe("a sentence as a routine", () => {
  test("is complete when it says everything", async () => {
    const model = filling(MONTHLY_FORM)
    const { routine, needs } = await draft(SENTENCE, model)
    expect(needs).toBeUndefined()
    expect(routine).toEqual({
      id: expect.stringMatching(/^rent-note-[0-9a-f]{8}$/) as unknown,
      name: "Rent note",
      on: true,
      when: {
        type: "time",
        time: "09:00",
        repeat: { every: "month", day: 1, step: 1 },
        missed: "once",
      },
      steps: [
        {
          do: "email",
          account: "gmail",
          to: [ROWAN],
          subject: "Rent for {month}",
          body: "Hello Rowan,\n\nThe rent goes out on {next 5}.\n\nAda",
        },
      ],
      alert: true,
    })
    expect(validateGateRoutine(routine).ok).toBe(true)
    expect(routinesProblem(routine === undefined ? [] : [routine])).toBe(
      undefined
    )
    expect(model.prompts).toEqual([
      `Today is Wednesday, 2027-02-10.\nThe owner's name is Ada Quill.\nThe owner's sentence: ${SENTENCE}`,
    ])
  })

  test("that is none gives none, and so does a form that never fits", async () => {
    expect(await draft("What is new?", filling({ routine: false }))).toEqual({})
    const broken = filling("{", { ...MONTHLY_FORM, steps: [] })
    expect(await draft(SENTENCE, broken)).toEqual({})
    expect(broken.requests).toHaveLength(2)
    expect(await draft(SENTENCE, filling("7"))).toEqual({})
  })

  test("with a blank that eido cannot fill in is asked for once more", async () => {
    const wrong = {
      ...MONTHLY_FORM,
      steps: [{ do: "todo", title: "Pay {name}" }],
    }
    const model = filling(wrong, TODO_FORM)
    const { routine } = await draft(SENTENCE, model)
    expect(routine?.steps).toEqual([{ do: "todo", title: "Water the plants" }])
    expect(model.prompts[1]).toContain(
      "Your last form could not be used: eido can’t fill in {name}."
    )
  })
})

describe("invariant: people and dates come from the owner's sentence", () => {
  const to = async (
    who: string,
    sentence: string,
    over: Partial<DraftDeps> = {}
  ) => {
    const [email] = MONTHLY_FORM.steps
    const { routine, needs } = await draft(
      sentence,
      filling({ ...MONTHLY_FORM, steps: [{ ...email, to: [who] }] }),
      over
    )
    const [step] = routine?.steps ?? []
    return { to: step?.do === "email" ? step.to : undefined, needs, routine }
  }

  test("an address that is written there is used", async () => {
    expect(
      await to("Ada@Lake.example", "Every 1st at 9 email ada@lake.example")
    ).toMatchObject({ to: ["ada@lake.example"], needs: undefined })
  })

  test.each([
    ["an address the model made up", EVE, "someone"],
    ["a person the model made up", "Bo Marsh", "someone"],
    ["someone nobody has an address of", "my landlord", "my landlord"],
  ])("%s is left to ask", async (_what, who, shown) => {
    const drafted = await to(who, "Every 1st at 9 email my landlord")
    expect(drafted).toMatchObject({
      to: [shown],
      needs: [{ what: "to", step: 0 }],
    })
    // Nor could it be saved like that.
    expect(
      routinesProblem(drafted.routine === undefined ? [] : [drafted.routine])
    ).toBe(`Rent note: ${shown} is no mail address`)
  })

  test("a name that two people go by is left to ask", async () => {
    expect(
      await to("Rowan", "Every 1st at 9 email Rowan", {
        addressesOf: () => [ROWAN, "rowan@lake.example"],
      })
    ).toMatchObject({ to: ["Rowan"], needs: [{ what: "to", step: 0 }] })
  })

  const mailForm = (who: string | undefined, ends: unknown = undefined) => ({
    ...TODO_FORM,
    when: {
      type: "mail",
      answers: false,
      ...(who === undefined ? {} : { who }),
    },
    ...(ends === undefined ? {} : { ends }),
  })

  test("whose mail starts or ends it is held to the same", async () => {
    const sentence =
      "When mail from hill.example arrives add a to-do, until Ada writes"
    expect(
      (
        await draft(
          sentence,
          filling(mailForm("hill.example", { type: "mail", who: "Ada" }))
        )
      ).needs
    ).toEqual([{ what: "ends" }])
    const known = await draft(
      "When Rowan Hill writes, add a to-do to water the plants",
      filling(mailForm("Rowan Hill"))
    )
    expect(known).toMatchObject({
      routine: {
        when: {
          type: "mail",
          people: { name: "Rowan Hill", match: [ROWAN] },
        },
      },
    })
    expect(known.needs).toBeUndefined()
    const invented = await draft(
      "When my landlord writes, add a to-do",
      filling(mailForm("evil.example.org"))
    )
    expect(invented).toMatchObject({
      routine: { when: { people: { name: "someone", match: ["someone"] } } },
      needs: [{ what: "when" }],
    })
    // Everyone at a mail provider, or in a country, is nobody in particular.
    for (const domain of ["gmail.com", "co.uk"])
      expect(
        (
          await draft(
            `When mail from ${domain} arrives add a to-do`,
            filling(mailForm(domain))
          )
        ).needs
      ).toEqual([{ what: "when" }])
    // An address that eido could not listen for as it is is left to the owner.
    expect(
      (
        await draft(
          "When Rowan Hill writes, add a to-do to water the plants",
          filling(mailForm("Rowan Hill")),
          { addressesOf: () => ["rowan@h\u00edll.example"] }
        )
      ).needs
    ).toEqual([{ what: "when" }])
  })

  const ending = async (sentence: string, ends: unknown) => {
    const { routine, needs } = await draft(
      sentence,
      filling({ ...TODO_FORM, ends })
    )
    return { ends: routine?.ends, needs }
  }

  test.each([
    ["until March 1, 2028", "2028-03-01"],
    ["until 2028-03-01", "2028-03-01"],
    ["until the end of the year", "2027-12-31"],
    ["until 1 Sept", "2027-09-01"],
  ])("a last date that is said is used: %s", async (said, date) => {
    expect(
      await ending(`Every 1st at 9 add a to-do ${said}`, { type: "date", date })
    ).toEqual({ ends: { type: "date", date }, needs: undefined })
  })

  test.each([
    ["that nobody said", "Every 1st at 9 add a to-do", "2027-08-01"],
    ["with another month", "Every 1st at 9 until March", "2027-08-01"],
    ["that is past", "Every 1st at 9 until 1 January", "2027-01-01"],
    ["that is none", "Every 1st at 9 until 2027-02-30", "2027-02-30"],
  ])("a last date %s is left to ask", async (_what, sentence, date) => {
    expect(await ending(sentence, { type: "date", date })).toEqual({
      ends: undefined,
      needs: [{ what: "ends" }],
    })
  })

  test("a number of runs is used only when it is said", async () => {
    const twice = { type: "runs", runs: 2 }
    expect(await ending("Every 1st at 9, twice", twice)).toEqual({
      ends: twice,
      needs: undefined,
    })
    expect(await ending("Every 1st at 9", twice)).toEqual({
      ends: undefined,
      needs: undefined,
    })
  })

  const timed = async (sentence: string, when: object) =>
    draft(
      sentence,
      filling({ ...TODO_FORM, when: { ...TODO_FORM.when, ...when } })
    )

  test("a time that nobody said is nine in the morning", async () => {
    const at = async (sentence: string, time: string) => {
      const { routine } = await timed(sentence, { time })
      return routine?.when.type === "time" ? routine.when.time : undefined
    }
    expect(await at("On the 1st of every month water plants", "14:35")).toBe(
      "09:00"
    )
    expect(await at("On the 1st of every month at 4 pm", "16:00")).toBe("16:00")
    expect(await at("Every evening on the 1st", "19:00")).toBe("19:00")
    const bill = await draft(
      "Before a bill is due add a to-do",
      filling({
        ...TODO_FORM,
        when: { type: "bill", daysBefore: 3, time: "11:11" },
      })
    )
    expect(bill.routine?.when).toEqual({
      type: "bill",
      daysBefore: 3,
      time: "09:00",
    })
  })

  test("a day of the month that nobody said is left to ask", async () => {
    const repeat = { every: "month", day: 17, step: 1 }
    expect(
      (await timed("Every month at 9 water the plants", { repeat })).needs
    ).toEqual([{ what: "when" }])
    expect(
      (
        await timed("On the last day of the month at 9", {
          repeat: { ...repeat, day: 31 },
        })
      ).needs
    ).toBeUndefined()
  })

  test("every other week counts from the first time it runs", async () => {
    const repeat = { every: "week", days: [1], step: 2 }
    // February 10, 2027 is a Wednesday.
    expect(
      (await timed("Every other Monday at 9", { repeat })).routine?.when
    ).toMatchObject({ from: "2027-02-15" })
    expect(
      (
        await timed("Every other Monday at 9 starting March 1", {
          repeat,
          from: "2027-03-01",
        })
      ).routine?.when
    ).toMatchObject({ from: "2027-03-01" })
    expect(
      (
        await timed("Every Monday at 9", {
          repeat: { ...repeat, step: 1 },
          from: "2027-06-07",
        })
      ).routine?.when
    ).not.toHaveProperty("from")
  })
})

describe("the account an email goes from", () => {
  test.each([
    ["the only one", SENTENCE, [GMAIL], "gmail", undefined],
    [
      "the one that is named",
      `${SENTENCE} from my Proton mail`,
      [GMAIL, PROTON],
      "proton-mail",
      undefined,
    ],
    [
      "to ask for when there are two",
      SENTENCE,
      [GMAIL, PROTON],
      "gmail",
      [{ what: "account" as const, step: 0 }],
    ],
    [
      "to ask for when there is none",
      SENTENCE,
      [],
      "mail",
      [{ what: "account" as const, step: 0 }],
    ],
  ])("is %s", async (_what, sentence, accounts, account, needs) => {
    const drafted = await draft(sentence, filling(MONTHLY_FORM), {
      accounts: () => Promise.resolve(accounts),
    })
    expect(drafted.routine?.steps[0]).toMatchObject({ account })
    expect(drafted.needs).toEqual(needs)
  })

  test("is to ask for while the gate, which knows them, is down", async () => {
    const drafted = await draft(SENTENCE, filling(MONTHLY_FORM), {
      accounts: () => Promise.reject(new Error("the gate is not reachable")),
    })
    expect(drafted.needs).toEqual([{ what: "account", step: 0 }])
  })
})

describe("whose address a name is", () => {
  let db: DatabaseSync
  let entityId: string
  const find = (name: string) =>
    createAddressBook(db, () => new Set([OWNER]))(name)

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const fixture = await ledgerFixture()
    ;({ db } = fixture)
    entityId = fixture.property.id
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  type Named = [name: string, address: string]
  /** A mail to these people, read from the owner's sent folder. */
  function wrote(
    id: string,
    to: Named[],
    { cc = [], headers = {} }: { cc?: Named[]; headers?: object } = {}
  ): void {
    const people = (["to", "cc"] as const).flatMap((role) =>
      (role === "to" ? to : cc).map(([name, address]) => ({
        role,
        name,
        address,
      }))
    )
    ingestBatch(db, {
      connector: "gmail",
      stream: "SENT",
      documents: [
        {
          sha256: sha(id),
          source: "gmail",
          sourceRef: id,
          mime: "message/rfc822",
          entityId,
          body: "Hello",
          headers: { references: [], ...headers },
          names: [{ role: "from", name: "Ada Quill" }, ...people],
          addresses: [{ role: "from", address: OWNER }, ...people],
        },
      ],
      nextCursor: "c",
    })
    recordSentMail(db, [sha(id)])
  }

  test("is told by how the owner addressed them", () => {
    wrote(
      "to-bo",
      [
        ["Bo Marsh", "bo@lake.example"],
        ["Cleo Varn", "cleo@lake.example"],
      ],
      { cc: [["Rowan Hill", ROWAN]] }
    )
    expect(find("Cleo Varn")).toEqual(["cleo@lake.example"])
    expect(find("cleo")).toEqual(["cleo@lake.example"])
    expect(find("Rowan Hill")).toEqual([ROWAN])
    expect(find("Rowan Lake")).toEqual([])
    expect(find("...")).toEqual([])
    // The owner is nobody to write to.
    expect(find("Ada Quill")).toEqual([])
  })

  const from = (id: string, address: string, name: string, more = {}) =>
    receive(db, entityId, "2027-01-03T08:00:00.000Z", {
      id,
      from: address,
      name,
      date: "2027-01-03T08:00:00.000Z",
      ...more,
    })

  test("invariant: is not told by a stranger who takes the name, nor by a forged mail", () => {
    wrote("mine", [[ROWAN, ROWAN]])
    from("m1", EVE, "Rowan Hill")
    from("m2", ROWAN, "Mallory", { signals: ["dmarc_fail"] })
    expect(find("Rowan Hill")).toEqual([])
    expect(find("Mallory")).toEqual([])
  })

  test("invariant: a name that a mail gave itself says nothing", () => {
    from("m1", EVE, "Rowan Hill")
    expect(find("Rowan Hill")).toEqual([])
    // The owner writes to that address, by another name or by none.
    wrote("to-eve", [["Mallory", EVE]])
    wrote("again", [[EVE, EVE]])
    expect(find("Rowan Hill")).toEqual([])
    expect(find("Eve")).toEqual([])
    // An answer carries the name of the mail it answers.
    wrote("answer", [["Rowan Hill", EVE]], {
      headers: { inReplyTo: "<m1@example.invalid>" },
    })
    wrote("later", [["Rowan Hill", EVE]], {
      headers: { references: ["<m1@example.invalid>"] },
    })
    expect(find("Rowan Hill")).toEqual([])
    expect(find("Mallory")).toEqual([EVE])
  })

  test("is not told by a mail that only says it is the owner's", () => {
    wrote("to-ada", [["Bo Marsh", "bo@lake.example"]])
    db.prepare("DELETE FROM mail_sent WHERE sha256 = ?").run(sha("to-ada"))
    expect(find("Bo Marsh")).toEqual([])
  })
})
