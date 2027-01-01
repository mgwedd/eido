import {
  BRIEF_ROUTINE,
  gateAuditActionLabel,
  KIND_ACCESS,
  validateGateRoutine,
} from "@eido/schemas"
import type { AssistantSurface } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { approvedRecipients } from "./email-rules"
import { pendingIntents, transition } from "../intents"
import {
  daily,
  GMAIL,
  mailFromRowan,
  rentNote,
  resultOf,
  routineGate,
} from "../routines/routine-gate.test-support"
import type { RoutineGate } from "../routines/routine-gate.test-support"
import {
  contentOf,
  declineSuggested,
  suggest,
  suggestedRoutines,
} from "../routines/suggestions"
import { routinesState } from "../routines/table"
import { fakePeople } from "../stand-ins/reader.test-support"
import type { FakePeople } from "../stand-ins/reader.test-support"
import { auditRows } from "../test-fixtures"
import { createAssistantServer } from "./mcp"
import { contextOf } from "./rules.test-support"
import { ASSISTANT_TOOLS, offeredTools } from "./tools"

// A suggestion as the remote assistant makes it, through the server that answers it.

let gate: RoutineGate
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Date.parse("2027-01-20T14:00:00.000Z"),
  })
  gate = routineGate()
  ceiling = undefined
  people = undefined
  open({ email: 1, todos: 1 })
})
afterEach(() => {
  gate.cleanup()
  vi.useRealTimers()
})

type Acts = { email: 0 | 1 | 2; todos: 0 | 1 | 2 }
function open({ email, todos }: Acts): void {
  gate.open({
    edition: 1,
    dial: 0,
    groups: [
      {
        id: "mallory",
        kind: "company",
        name: "Evil",
        about: "",
        match: ["evil.example"],
        areas: ["email"],
      },
    ],
    lines: [
      { party: "claude", thing: "area:email", see: 30, hide: [], act: email },
      { party: "claude", thing: "area:todos", see: 30, hide: [], act: todos },
      { party: "claude", thing: "group:mallory", act: 0 },
    ],
  })
}

const SURFACES: readonly AssistantSurface[] = ["proposals"]
let ceiling: readonly AssistantSurface[] | undefined
/** The table of stand-ins, when the party has one. */
let people: FakePeople | undefined
const context = () =>
  contextOf(gate, {
    ...(ceiling === undefined ? {} : { surfaces: ceiling }),
    ...(people === undefined ? {} : { people }),
    ...(gate.state.mailSenders === undefined
      ? {}
      : { mailSenders: gate.state.mailSenders }),
  })
const offered = () =>
  offeredTools(gate.db, SURFACES, context()).map(({ tool }) => tool.name)

type Answer = { error?: { message: string }; text: string; isError: boolean }
async function call(args: unknown): Promise<Answer> {
  const server = createAssistantServer({
    offers: () => offeredTools(gate.db, SURFACES, context()),
    context,
  })
  const reply = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "propose_routine", arguments: args },
  })
  const { error, result } = JSON.parse(JSON.stringify(reply)) as {
    error?: { message: string }
    result?: { content: { text: string }[]; isError?: boolean }
  }
  return {
    ...(error === undefined ? {} : { error }),
    text: result?.content[0]?.text ?? "",
    isError: result?.isError === true,
  }
}

const suggestion = (more: object = {}) => ({
  ...contentOf(rentNote()),
  ...more,
})
const email = (more: object = {}) => ({
  do: "email",
  to: ["rowan@hill.example"],
  subject: "Rent for {month}",
  body: "Hello Rowan",
  ...more,
})
/** Another routine than `suggestion()`, by what it does. */
const other = (name: string) =>
  suggestion({ name, steps: [{ do: "todo", title: `Call ${name}` }] })
const decline = () => {
  expect(declineSuggested(gate.db, waiting()[0]?.id ?? "")).toBe(true)
}
const waiting = () => suggestedRoutines(gate.db).map(({ routine: own }) => own)

describe("propose_routine", () => {
  it("keeps what was suggested for the owner, and says that it waits", async () => {
    const answer = await call(suggestion())
    expect(JSON.parse(answer.text)).toEqual({
      state: "suggested",
      next: "It waits in eido for the owner, who can change it before they turn it on. It does nothing until then, and it is no proposal, so proposal_status does not know it.",
    })
    const [own] = waiting()
    expect(own).toEqual({ ...rentNote(), id: own?.id })
    expect(validateGateRoutine(own).ok).toBe(true)
    expect(
      auditRows(gate.db)
        .slice(-2)
        .map(({ action }) => gateAuditActionLabel(action))
    ).toEqual(["Claude suggested a routine", "Claude used eido"])
  })

  it("fills in the account when the owner has one, and asks when they have two", async () => {
    await call(suggestion({ steps: [email()] }))
    expect(waiting()[0]?.steps).toEqual([email({ account: "gmail" })])
    gate.state.mailSenders = () =>
      Promise.resolve([
        { connector: "gmail", address: "a@example.com" },
        { connector: "proton-mail", address: "b@example.com" },
      ])
    expect((await call(suggestion({ steps: [email()], name: "B" }))).text).toBe(
      "say which account sends it: gmail or proton-mail"
    )
    gate.state.mailSenders = () => Promise.resolve([])
    expect(
      (await call(suggestion({ steps: [email()], name: "C" }))).text
    ).toContain("eido has no account it can send from now")
    expect(waiting()).toHaveLength(1)
  })

  it.each<[string, unknown, string]>([
    [
      "what the model on the Mac would write",
      suggestion({ steps: [{ do: "write", request: "a note" }] }),
      "each step must do one of email, todo, ask",
    ],
    [
      "a brief",
      suggestion({ steps: [{ do: "brief" }] }),
      "each step must do one of email, todo, ask",
    ],
    ["steps that are no list", suggestion({ steps: "all" }), "$.steps"],
    ["a step that is no step", suggestion({ steps: [7] }), "$.steps"],
    ["a name of its own for it", { ...rentNote() }, "unexpected argument id"],
    [
      "a blank that is none",
      suggestion({ steps: [{ do: "todo", title: "{amount}" }] }),
      "eido can’t fill in {amount}",
    ],
    [
      "text the owner would not see",
      suggestion({ steps: [email({ body: "Hello\u200B" })] }),
      "Note to the landlord: the email holds a tab, a control character or an invisible one; use plain text",
    ],
    [
      "everyone at a mail provider",
      suggestion({
        when: {
          type: "mail",
          answers: false,
          people: { name: "Rowan", match: ["gmail.com"] },
        },
      }),
      "anyone can have an address at gmail.com, so name the whole address",
    ],
    [
      "an end by mail from someone with more than an address",
      suggestion({
        ends: {
          type: "mail",
          people: { name: "Rowan", match: ["Rowan <rowan@hill.example>"] },
        },
      }),
      "write whose mail it is as a bare address such as name@example.com, or a domain, in plain small letters",
    ],
  ])("refuses %s", async (_what, args, message) => {
    const answer = await call(args)
    expect(answer.isError).toBe(true)
    expect(answer.text).toContain(message)
    expect(waiting()).toEqual([])
  })

  it("keeps the same suggestion once, and at most five", async () => {
    await call(suggestion())
    expect(JSON.parse((await call(suggestion())).text)).toMatchObject({
      state: "suggested",
      duplicate: true,
    })
    // It is the same one under another name, or with an alert.
    for (const more of [{ name: "Rent" }, { alert: true }])
      expect(JSON.parse((await call(suggestion(more))).text)).toMatchObject({
        duplicate: true,
      })
    for (const name of ["2", "3", "4", "5"]) await call(other(name))
    const full = await call(other("6"))
    expect([full.isError, full.text]).toEqual([
      true,
      "5 routines you suggested already wait for the owner; ask them to look at those in eido first",
    ])
    expect(waiting().map(({ name }) => name)).toEqual([
      "Note to the landlord",
      "2",
      "3",
      "4",
      "5",
    ])
  })

  it("keeps five of each assistant, and tells none of another's", async () => {
    for (const name of ["1", "2", "3", "4", "5"])
      suggest(
        gate.db,
        "other",
        contentOf(rentNote({ steps: [{ do: "todo", title: `Call ${name}` }] })),
        Date.now(),
        new Set()
      )
    for (const name of ["6", "7", "8", "9", "10"])
      expect((await call(other(name))).isError).toBe(false)
    expect((await call(other("11"))).isError).toBe(true)
    // The owner sees them all.
    expect(waiting()).toHaveLength(10)
  })

  it("does not ask again for a month what the owner turned down", async () => {
    await call(suggestion())
    decline()
    for (const more of [{}, { name: "Rent" }, { alert: true }])
      expect((await call(suggestion(more))).text).toContain(
        "turned this same routine"
      )
    expect(waiting()).toEqual([])
    vi.setSystemTime(Date.parse("2027-02-20T14:00:00.000Z"))
    await call(suggestion())
    expect(waiting()).toHaveLength(1)
  })

  it("does not suggest again what the owner turned on, for as long as they have it", async () => {
    await call(suggestion())
    await gate.save(waiting())
    const again = await call(suggestion())
    expect([again.isError, again.text]).toEqual([
      true,
      "the owner turned this same routine on already, so there is nothing to suggest",
    ])
    expect(waiting()).toEqual([])
    await gate.save([])
    await call(suggestion())
    expect(waiting()).toHaveLength(1)
  })

  it("suggests nothing for a day after the owner turned down three", async () => {
    const at = (iso: string) => vi.setSystemTime(Date.parse(iso))
    for (const [hour, name] of ["14", "15", "16"].entries()) {
      at(`2027-01-20T${name}:00:00.000Z`)
      expect((await call(other(String(hour)))).isError).toBe(false)
      decline()
    }
    at("2027-01-21T13:59:00.000Z")
    const refused = await call(other("4"))
    expect([refused.isError, refused.text]).toEqual([
      true,
      "the owner turned down 3 suggested routines in the last 24 hours, so eido takes no more for now; do not suggest another before tomorrow",
    ])
    expect(waiting()).toEqual([])
    at("2027-01-21T14:00:00.000Z")
    expect((await call(other("4"))).isError).toBe(false)
  })

  it("leaves out of that what was turned down while the clock was ahead", async () => {
    vi.setSystemTime(Date.parse("2027-03-10T14:00:00.000Z"))
    for (const name of ["1", "2", "3"]) {
      await call(other(name))
      decline()
    }
    vi.setSystemTime(Date.parse("2027-01-21T14:00:00.000Z"))
    expect((await call(other("4"))).isError).toBe(false)
  })
})

describe("what the owner's rules let an assistant suggest", () => {
  const TODO = { do: "todo", title: "Call" }
  const ASK = { do: "ask", question: "What came in?" }

  it.each<[string, Acts, object, boolean]>([
    ["an email with email open", { email: 1, todos: 0 }, email(), true],
    ["an email with email closed", { email: 0, todos: 1 }, email(), false],
    ["a to-do with to-dos open", { email: 0, todos: 1 }, TODO, true],
    ["a to-do with to-dos closed", { email: 1, todos: 0 }, TODO, false],
    ["a question with email open", { email: 1, todos: 0 }, ASK, true],
    ["a question with email closed", { email: 0, todos: 1 }, ASK, false],
    [
      "an email to someone the owner closed",
      { email: 2, todos: 2 },
      email({ cc: ["mallory@evil.example"] }),
      false,
    ],
  ])("%s", async (_what, acts, step, kept) => {
    open(acts)
    const answer = await call(suggestion({ steps: [step] }))
    expect(answer.isError).toBe(!kept)
    expect(waiting()).toHaveLength(kept ? 1 : 0)
    if (!kept)
      expect(answer.text).toBe(
        "eido refused this routine: the owner does not let you ask for all that is in it"
      )
  })

  it.each<[string, Acts, readonly AssistantSurface[] | undefined]>([
    ["the rules close email", { email: 0, todos: 1 }, undefined],
    ["the Mac keeps it from email", { email: 2, todos: 1 }, ["proposals"]],
  ])(
    "says nothing of the owner's accounts when %s",
    async (_what, acts, surfaces) => {
      open(acts)
      ceiling = surfaces
      let looked = 0
      for (const senders of [
        [],
        [GMAIL],
        [GMAIL, { connector: "proton-mail", address: "b@example.com" }],
      ]) {
        gate.state.mailSenders = () => {
          looked += 1
          return Promise.resolve(senders)
        }
        for (const account of [{}, { account: "gmail" }, { account: "other" }])
          expect(
            await call(suggestion({ steps: [TODO, email(account)] }))
          ).toEqual({
            text: "eido refused this routine: the owner does not let you ask for all that is in it",
            isError: true,
          })
      }
      expect(looked).toBe(0)
    }
  )

  it("keeps to what the Mac lets the assistant do about email, whatever the rules say", async () => {
    open({ email: 2, todos: 2 })
    ceiling = ["proposals"]
    for (const step of [email(), ASK])
      expect((await call(suggestion({ steps: [step] }))).isError).toBe(true)
    expect((await call(suggestion({ steps: [TODO] }))).isError).toBe(false)
    ceiling = ["proposals", "email"]
    expect((await call(suggestion({ steps: [ASK] }))).isError).toBe(false)
  })

  it.each<[string, object]>([
    ["starts on a mail", { when: mailFromRowan }],
    [
      "starts on a bill",
      { when: { type: "bill", daysBefore: 3, time: "09:00" } },
    ],
    [
      "ends on a mail",
      { ends: { type: "mail", people: mailFromRowan.people } },
    ],
  ])("one that %s needs email open too", async (_what, more) => {
    const own = suggestion({ steps: [TODO], ...more })
    open({ email: 0, todos: 1 })
    expect((await call(own)).isError).toBe(true)
    open({ email: 1, todos: 1 })
    ceiling = ["proposals"]
    expect((await call(own)).isError).toBe(true)
    ceiling = undefined
    expect((await call(own)).isError).toBe(false)
    expect(waiting()).toHaveLength(1)
  })

  it("needs every step to be allowed", async () => {
    open({ email: 0, todos: 1 })
    expect((await call(suggestion({ steps: [TODO, ASK] }))).isError).toBe(true)
  })

  it("does not offer the tool when neither is open, nor without a connector it could use", () => {
    expect(offered()).toContain("propose_routine")
    open({ email: 0, todos: 0 })
    expect(offered()).not.toContain("propose_routine")
    open({ email: 0, todos: 1 })
    expect(offered()).toContain("propose_routine")
    gate.db.exec("UPDATE connectors SET enabled = 0")
    expect(offered()).not.toContain("propose_routine")
  })

  it("does not offer it while the rules are only what earlier settings came to", () => {
    const access = { ...context().access(), carriedOver: true as const }
    expect(
      offeredTools(gate.db, SURFACES, { party: "claude", access: () => access })
        .map(({ tool }) => tool.name)
        .filter((name) => name === "propose_routine")
    ).toEqual([])
  })

  it("names the areas of the kinds it suggests", () => {
    const tool = ASSISTANT_TOOLS.find(({ name }) => name === "propose_routine")
    expect(tool?.suggests?.map((kind) => KIND_ACCESS[kind].area)).toEqual(
      tool?.areas
    )
  })
})

describe("invariant: a remote assistant's suggestion is never in force", () => {
  it("under any rules, and however often it is made", async () => {
    open({ email: 2, todos: 2 })
    const TODAY = "2027-01-20"
    const answer = await call(
      suggestion({ when: daily, steps: [{ do: "todo", title: "Call" }] })
    )
    expect(answer.isError).toBe(false)
    const [own] = waiting()
    if (own === undefined) throw new Error("nothing suggested")
    expect(routinesState(gate.db).routines.map((held) => held.routine)).toEqual(
      [BRIEF_ROUTINE]
    )
    expect(pendingIntents(gate.db)).toEqual([])
    expect((await gate.propose(own.id, { slot: TODAY, step: 0 })).status).toBe(
      409
    )
    expect((await gate.ask("GET", "/routines")).body).toEqual({
      routines: [
        {
          routine: BRIEF_ROUTINE,
          since: "2020-01-01T00:00:00.000Z",
          endsSince: "2020-01-01T00:00:00.000Z",
        },
      ],
    })
    expect(gate.ran).toEqual([])
    // Only the owner's tap does it.
    await gate.save([own])
    expect((await gate.propose(own.id, { slot: TODAY, step: 0 })).status).toBe(
      201
    )
  })

  it("nor can it take the place of one that is, by its name or its words", async () => {
    await gate.save([rentNote()])
    await call({ ...suggestion(), alert: true })
    expect(routinesState(gate.db).routines.map((held) => held.routine)).toEqual(
      [rentNote()]
    )
    expect(waiting()[0]?.id).not.toBe(rentNote().id)
  })
})

/** The approval of a passkey as the ledger keeps it, without the ceremony. */
function approveAsRecorded(id: string): void {
  gate.db.exec(
    "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES ('c', 'synthetic', 0, 'now')"
  )
  gate.db
    .prepare(
      "INSERT INTO approval_nonces (nonce, intent_id, issued_at, used_at) VALUES ('n', ?, 'then', 'now')"
    )
    .run(id)
  gate.db
    .prepare(
      "INSERT INTO approvals (intent_id, bundle_hash, decision, signature, credential_id, sign_count, nonce, decided_at) SELECT id, payload_hash, 'approved', 'synthetic', 'c', 0, 'n', 'now' FROM intents WHERE id = ?"
    )
    .run(id)
}

describe("invariant: a suggestion that names a person by their stand-in", () => {
  const ROWAN = { name: "Rowan Hill", address: "rowan@hill.example" }
  const DANA = { name: "Dana Whitlock", address: "dana@yard.example" }
  let rowan: string
  let dana: string

  beforeEach(() => {
    people = fakePeople([ROWAN, DANA])
    rowan = people.give(ROWAN)
    dana = people.give(DANA)
  })

  const byStandIn = (more: object = {}) =>
    suggestion({ steps: [email({ account: "gmail", to: [rowan] })], ...more })
  const written = () => suggestion({ steps: [email({ account: "gmail" })] })
  const column = (id: string) =>
    gate.db.prepare("SELECT wording FROM intents WHERE id = ?").get(id)?.[
      "wording"
    ]

  it("is shown to the owner with the person in it, and answered like any other", async () => {
    const answer = await call(
      byStandIn({
        name: `Note to ${rowan}`,
        when: {
          type: "mail",
          answers: false,
          people: { name: dana, match: [dana] },
        },
      })
    )
    expect(JSON.parse(answer.text)).toMatchObject({ state: "suggested" })
    expect(answer.text).not.toMatch(/Rowan|Dana|hill|yard/u)
    const [shown] = suggestedRoutines(gate.db)
    expect(shown?.routine).toMatchObject({
      name: "Note to Rowan Hill",
      when: {
        people: { name: "Dana Whitlock", match: ["dana@yard.example"] },
      },
      steps: [{ to: ["rowan@hill.example"] }],
    })
    expect(JSON.stringify(shown?.routine)).not.toContain("[Person")
    expect(shown?.filledIn).toContain('"Rowan Hill", rowan@hill.example')
    expect(shown?.filledIn).toContain('"Dana Whitlock", dana@yard.example')
  })

  it("says nothing about whom it named when the same one is written out", async () => {
    const first = await call(byStandIn())
    const guess = await call(written())
    expect(guess.text).toBe(first.text)
    expect(guess.text).not.toContain("duplicate")
    expect(waiting()).toHaveLength(2)
    // The same words again are the same suggestion.
    expect((await call(byStandIn())).text).toContain('"duplicate":true')
  })

  it("answers the same to a right and a wrong guess beside a stand-in", async () => {
    const both = (other: string) =>
      call(
        byStandIn({
          steps: [email({ account: "gmail", to: [rowan], cc: [other] })],
        })
      )
    const right = await both("rowan@hill.example")
    const wrong = await both("rowan@other.example")
    expect(right.text).toBe(wrong.text)
    expect(right.isError).toBe(false)
  })

  it("is kept also where the rules close the person, which would say who it is", async () => {
    const closed = people?.give({ name: "Mal", address: "mal@evil.example" })
    expect(
      await call(
        suggestion({ steps: [email({ account: "gmail", to: [closed] })] })
      )
    ).toMatchObject({ isError: false })
    expect(
      await call(
        suggestion({
          steps: [email({ account: "gmail", to: ["mal@evil.example"] })],
        })
      )
    ).toMatchObject({ isError: true })
  })

  it.each([
    ["the subject", (as: string) => ({ subject: `For ${as}` })],
    ["the text", (as: string) => ({ body: `Hello ${as}` })],
  ])("takes none in %s, whoever it stands for", async (_, step) => {
    const answerFor = (as: string) =>
      call(suggestion({ steps: [email({ account: "gmail", ...step(as) })] }))
    const given = await answerFor(rowan)
    expect(given.isError).toBe(true)
    expect(given.text).toContain("eido puts no name")
    expect((await answerFor("[Person BCD99]")).text).toBe(given.text)
    expect(waiting()).toEqual([])
  })

  it.each([
    ["the title of a to-do", (as: string) => ({ do: "todo", title: as })],
    ["a question", (as: string) => ({ do: "ask", question: `Ask ${as}` })],
  ])("takes none in %s", async (_, step) => {
    const answer = await call(suggestion({ steps: [step(rowan)] }))
    expect(answer.text).toContain("eido puts no name")
    expect(waiting()).toEqual([])
  })

  it("refuses one eido did not give, in a name or as a recipient", async () => {
    for (const more of [
      { name: "[Person BCD99]" },
      { steps: [email({ account: "gmail", to: ["[Person BCD99]"] })] },
    ])
      expect((await call(suggestion(more))).isError).toBe(true)
    expect(waiting()).toEqual([])
  })

  const mailFrom = (name: string, match: string[]) => ({
    type: "mail" as const,
    answers: false,
    people: { name, match },
  })

  it.each([
    [
      "the name of whose mail it waits for",
      (as: string) => ({ when: mailFrom(as, ["yard@yard.example"]) }),
    ],
    [
      "the name of whose mail ends it",
      (as: string) => ({
        ends: {
          type: "mail",
          people: mailFrom(as, ["yard@yard.example"]).people,
        },
      }),
    ],
    ["its own name", (as: string) => ({ name: `Note to ${as}` })],
  ])(
    "is no duplicate of the same one written out, with a stand-in only in %s",
    async (_, part) => {
      const first = await call(suggestion(part(rowan)))
      const guess = await call(suggestion(part("Rowan Hill")))
      expect(first.isError).toBe(false)
      expect(guess.text).toBe(first.text)
      expect((await call(suggestion(part(rowan)))).text).toContain(
        '"duplicate":true'
      )
    }
  )

  it.each([
    ["as eido writes it", "mal@evil.example", "one"],
    ["in the next step", "mal@evil.example", "two"],
  ])(
    "refuses a closed address written outright %s, as without the stand-in",
    async (_, outright, steps) => {
      const mal = people?.give({ name: "Mal", address: "mal@evil.example" })
      const byName = email({ account: "gmail", to: [mal] })
      const written = email({ account: "gmail", to: [outright] })
      const alone = await call(suggestion({ steps: [written] }))
      const beside = await call(
        suggestion({
          steps:
            steps === "one"
              ? [email({ account: "gmail", to: [mal], cc: [outright] })]
              : [byName, written],
        })
      )
      expect(alone.isError).toBe(true)
      expect(beside.text).toBe(alone.text)
      expect(waiting()).toEqual([])
    }
  )

  const many = Array.from(
    { length: 19 },
    (_, n) => `a${String(n)}@yard.example`
  )
  it.each([
    ["a list that is one too long", (guess: string) => [guess, ...many]],
    ["a list", (guess: string) => [guess]],
    ["capital letters", (guess: string) => [guess.toUpperCase()]],
  ])(
    "answers the same to a right and a wrong guess beside a stand-in in %s of mail addresses",
    async (_, list) => {
      const mal = people?.give({ name: "Mal", address: "mal@evil.example" })
      const answerFor = (guess: string) =>
        call(
          suggestion({
            when: mailFrom("Yard", [mal ?? "", ...list(guess)]),
            steps: [email({ account: "gmail", to: [mal] })],
          })
        )
      const right = await answerFor("mal@evil.example")
      gate.db.exec("DELETE FROM routine_suggestions")
      const wrong = await answerFor("mal@other.example")
      expect(right.text).toBe(wrong.text)
    }
  )

  it.each([
    ["by their stand-in", true, "to"],
    ["by their stand-in in a copy", true, "cc"],
    ["by their stand-in and written outright", true, "both"],
    ["written out", false, "to"],
  ])(
    "vouches for nobody with what it sends to someone named %s",
    async (_, hidden, field) => {
      const step = {
        to: { to: [rowan] },
        cc: { to: ["dana@yard.example"], cc: [rowan] },
        both: { to: [rowan], cc: ["rowan@hill.example"] },
      }[field as "to" | "cc" | "both"]
      await call(
        hidden
          ? byStandIn({ steps: [email({ account: "gmail", ...step })] })
          : written()
      )
      const [own] = waiting()
      if (own === undefined) throw new Error("nothing was suggested")
      await gate.save([own])
      vi.setSystemTime(Date.parse("2027-02-01T14:00:00.000Z"))
      const { id } = resultOf(
        await gate.propose(own.id, { slot: "2027-02-01", step: 0 })
      )
      expect(column(id) !== null).toBe(hidden)
      approveAsRecorded(id)
      transition(gate.db, id, "approved", "approver")
      transition(gate.db, id, "executed", "executor")
      expect([...approvedRecipients(gate.db)]).toEqual(
        hidden ? [] : ["rowan@hill.example"]
      )
    }
  )
})
