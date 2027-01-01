import type { DatabaseSync } from "node:sqlite"
import {
  GateRequestError,
  GateUnavailableError,
  GateUnconfirmedError,
} from "@eido/gate"
import type { AppleClient } from "@eido/gate"
import {
  validateCoreApiError,
  validateCoreApiProposalResponse,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { createModelClient } from "../inference/client"
import { createInferenceQueue } from "../inference/queue"
import { startStubModelServer } from "../inference/stub-server"
import type { StubModelServer } from "../inference/stub-server"
import { ledgerFixture } from "../ledger/ledger.test-support"
import type { ProfileStore } from "../profile/store"
import { createProposalLimiter } from "../propose/limiter"
import { fakeGate } from "../propose/propose.test-support"
import type { GateAnswer } from "../propose/propose.test-support"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"
import { createProposer } from "./proposal-route"
import type { ProposalRouteDeps } from "./proposal-route"

const REMINDER = {
  kind: "apple.reminder_create",
  args: { listId: "list-1", title: "Call Cleo" },
}
const EVENT = {
  kind: "apple.event_create",
  args: {
    calendarId: "cal-1",
    title: "Lunch with Cleo",
    start: "2030-03-04T12:00:00.000Z",
    end: "2030-03-04T13:00:00.000Z",
    allDay: false,
  },
}
const reply = (intents: unknown[]): string =>
  JSON.stringify({ result: "intents", intents })

let db: DatabaseSync
let profile: ProfileStore
let server: StubModelServer | undefined

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  profile = fixture.profile
})

afterEach(async () => {
  db.close()
  await server?.close()
  server = undefined
})

function fakeHelper(): Pick<
  AppleClient,
  "listCalendars" | "listReminderLists" | "listReminders"
> {
  return {
    listCalendars: vi.fn(() =>
      Promise.resolve({
        calendars: [
          { id: "cal-1", title: "Personal", writable: true },
          { id: "cal-2", title: "Work", writable: true },
        ],
      })
    ),
    listReminderLists: vi.fn(() =>
      Promise.resolve({
        calendars: [{ id: "list-1", title: "Tasks", writable: true }],
      })
    ),
    listReminders: vi.fn(() => Promise.resolve({ reminders: [] })),
  }
}

async function proposerDeps(
  replies: string[],
  gate: ProposalRouteDeps["gate"],
  extra: Partial<ProposalRouteDeps> = {}
): Promise<ProposalRouteDeps> {
  server = await startStubModelServer({
    contextTokens: 32768,
    replies: replies.map((text) => ({ deltas: [text] })),
  })
  const queue = createInferenceQueue(
    createModelClient({
      baseUrl: server.url,
      contextTokens: 32768,
      maxReplyTokens: 500,
    })
  )
  return {
    db,
    gate,
    queue: () => Promise.resolve(queue),
    limiter: createProposalLimiter({ maxProposalsPerHour: 100 }),
    budgetTokens: () => 2000,
    timezone: () => Promise.resolve("Etc/UTC"),
    charsPerToken: 3,
    maxIntentsPerRequest: 5,
    now: () => new Date("2030-03-01T12:00:00.000Z"),
    ...extra,
  }
}

function handlerFor(deps: ProposalRouteDeps): ApiHandler {
  const propose = createProposer(deps)
  return createApiHandler({
    profile,
    allowedHosts: ["core.test"],
    proposeFromText: (text, picks, { spoken }) =>
      propose(text, picks, { spoken }),
  })
}

function post(handle: ApiHandler, body: unknown): Promise<Response> {
  return handle(
    new Request("http://core.test/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )
}

async function errorOf(
  response: Response
): Promise<{ code: string; message: string }> {
  const checked = validateCoreApiError(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value.error
}

const prompt = (): string =>
  server?.completions()[0]?.turns.at(-1)?.content ?? ""
const offered = (): string[] =>
  /Intent kinds offered for this request: (.*)/
    .exec(prompt())?.[1]
    ?.split(", ") ?? []

describe("POST /proposals with the Apple connector configured", () => {
  test("'remind me to call Cleo' reaches the gate as an apple.reminder_create", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([REMINDER])], gate, {
      apple: { client: fakeHelper(), selection: { kind: "all" } },
    })
    const response = await post(handlerFor(deps), {
      text: "Remind me to call Cleo",
    })
    expect(response.status).toBe(200)
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value).toEqual({
      status: "proposed",
      intents: [
        {
          intentId: "int_1",
          kind: "apple.reminder_create",
          title: "Call Cleo",
          tier: "approval",
          state: "pending",
          activityHref: "/?open=done&intent=int_1",
        },
      ],
    })
    expect(gate.proposals.map((p) => p.intent)).toEqual([REMINDER])
    expect(gate.proposals[0]?.origin).toBe("reactive")
    expect(offered()).toContain("apple.reminder_create")
    expect(prompt()).toContain("- listId=list-1 | Tasks")
  })

  test("each intent carries the kind of the intent the gate stored, in the order proposed", async () => {
    const deps = await proposerDeps(
      [reply([EVENT, REMINDER]), '{"choice":"1"}'],
      fakeGate([
        { id: "int_a", tier: "approval", state: "pending" },
        { id: "int_b", tier: "auto", state: "approved" },
      ]),
      { apple: { client: fakeHelper(), selection: { kind: "all" } } }
    )
    const response = await post(handlerFor(deps), {
      text: "Add lunch with Cleo to my calendar and remind me to call Cleo",
    })
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(
      checked.value.intents.map(({ intentId, kind }) => [intentId, kind])
    ).toEqual([
      ["int_a", "apple.event_create"],
      ["int_b", "apple.reminder_create"],
    ])
  })

  test("the request is about no document: the gate's sources name an empty pack", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([REMINDER])], gate, {
      apple: { client: fakeHelper(), selection: { kind: "all" } },
    })
    await post(handlerFor(deps), { text: "Remind me to call Cleo" })
    expect(gate.proposals[0]?.sources?.documentIds).toEqual([])
    expect(gate.proposals[0]?.sources?.contextPackId).toMatch(
      /^cp_[0-9a-f]{32}$/
    )
  })

  test("only the calendars the owner selected are offered", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([EVENT])], gate, {
      apple: {
        client: fakeHelper(),
        selection: { kind: "ids", ids: ["cal-1"] },
      },
    })
    await post(handlerFor(deps), { text: "Add lunch with Cleo to my calendar" })
    expect(prompt()).toContain("calendarId=cal-1 |")
    expect(prompt()).not.toContain("calendarId=cal-2")
  })
})

describe("POST /proposals with two writable Apple calendars", () => {
  const ask = { text: "Add lunch with Cleo to my calendar" }
  const apple = { client: fakeHelper(), selection: { kind: "all" } } as const

  test("asks which calendar when the model is unsure and sends nothing to the gate", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps(
      [reply([EVENT]), '{"choice":"unsure"}'],
      gate,
      { apple }
    )
    const response = await post(handlerFor(deps), ask)
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value).toEqual({
      status: "needs_choice",
      intents: [],
      choice: {
        target: "apple_calendar",
        options: [
          { value: "cal-1", label: "Personal" },
          { value: "cal-2", label: "Work" },
        ],
      },
    })
    expect(gate.proposals).toEqual([])
  })

  test("the same request with the picked calendar proposes the event on it", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([EVENT])], gate, { apple })
    const response = await post(handlerFor(deps), {
      ...ask,
      picks: { appleCalendar: "cal-2" },
    })
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value.status).toBe("proposed")
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...EVENT, args: { ...EVENT.args, calendarId: "cal-2" } },
    ])
  })
})

describe("POST /proposals with Things projects and areas", () => {
  const TODO = {
    kind: "things.add_todo",
    args: { title: "Draft the launch notes" },
  }
  const ask = { text: "Add a todo to draft the launch notes" }
  const things = {
    listAreas: () => Promise.resolve([{ id: "area-home", name: "Home" }]),
    listProjects: () =>
      Promise.resolve([
        {
          id: "proj-site",
          name: "Website relaunch",
          area: null,
          status: "open" as const,
          headings: [],
          todoCount: 0,
        },
      ]),
  }

  test("asks which Things list when the model is unsure and sends nothing to the gate", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps(
      [reply([TODO]), '{"choice":"unsure"}'],
      gate,
      { things }
    )
    const response = await post(handlerFor(deps), ask)
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value).toEqual({
      status: "needs_choice",
      intents: [],
      choice: {
        target: "things_list",
        options: [
          { value: "inbox", label: "Inbox" },
          { value: "area:area-home", label: "Home (area)" },
          { value: "project:proj-site", label: "Website relaunch" },
        ],
      },
    })
    expect(gate.proposals).toEqual([])
  })

  test("the same request with the picked project proposes the to-do in it", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([TODO])], gate, { things })
    const response = await post(handlerFor(deps), {
      ...ask,
      picks: { thingsList: "project:proj-site" },
    })
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value.status).toBe("proposed")
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...TODO, args: { ...TODO.args, project: "proj-site" } },
    ])
  })
})

describe("POST /proposals without the Apple connector", () => {
  test("no Apple create kind is offered, and a reply naming one never reaches the gate", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps(
      [reply([REMINDER]), reply([REMINDER])],
      gate
    )
    const response = await post(handlerFor(deps), {
      text: "Remind me to call Cleo",
    })
    expect(offered().filter((k) => k.startsWith("apple."))).toEqual([])
    expect(gate.proposals).toEqual([])
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value).toMatchObject({ status: "rejected", intents: [] })
  })
})

const SEND = {
  kind: "email.send",
  args: {
    to: ["cleo.varn@example.invalid"],
    subject: "Lunch",
    body: "Lorem ipsum.",
  },
}
const GMAIL = { connector: "gmail", label: "casey@example.invalid" }
const PROTON = {
  connector: "proton-mail",
  label: "casey@proton.example.invalid",
}
const MAIL_ACCOUNTS = [GMAIL, PROTON]

describe("POST /proposals for an email, with two mail connectors enabled", () => {
  const emailConnectors = () => Promise.resolve(MAIL_ACCOUNTS)

  test("asks which connector and sends nothing to the gate", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([SEND])], gate, { emailConnectors })
    const response = await post(handlerFor(deps), {
      text: "Email Cleo to ask about lunch",
    })
    expect(response.status).toBe(200)
    const checked = validateCoreApiProposalResponse(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value).toEqual({
      status: "needs_connector",
      intents: [],
      connectors: MAIL_ACCOUNTS,
    })
    expect(gate.proposals).toEqual([])
  })

  test("the same request with a connector proposes the email on it", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([SEND])], gate, { emailConnectors })
    const response = await post(handlerFor(deps), {
      text: "Email Cleo to ask about lunch",
      connector: "proton-mail",
    })
    expect(response.status).toBe(200)
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...SEND, connector: "proton-mail" },
    ])
  })

  test("a connector that is not an enabled mail connector is refused as invalid input, before any model runs", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([SEND])], gate, { emailConnectors })
    const response = await post(handlerFor(deps), {
      text: "Email Cleo to ask about lunch",
      connector: "things",
    })
    expect(response.status).toBe(422)
    expect((await errorOf(response)).code).toBe("invalid")
    expect(server?.completions()).toEqual([])
    expect(gate.proposals).toEqual([])
  })
})

describe("POST /proposals for an email, with one mail connector enabled", () => {
  test("proposes it on that connector without asking", async () => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([SEND])], gate, {
      emailConnectors: () => Promise.resolve([PROTON]),
    })
    const response = await post(handlerFor(deps), {
      text: "Email Cleo to ask about lunch",
    })
    expect(response.status).toBe(200)
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...SEND, connector: "proton-mail" },
    ])
  })
})

describe("a request that is stopped", () => {
  const TWO = reply([
    REMINDER,
    { ...REMINDER, args: { ...REMINDER.args, title: "Call Robin" } },
  ])
  /** The fake gate, which has the request stopped at its nth proposal, before it answers. */
  function stoppedAt(nth: number, script: GateAnswer[] = []) {
    const stop = new AbortController()
    const inner = fakeGate(script)
    const gate: ProposalRouteDeps["gate"] = {
      propose: async (proposal) => {
        if (inner.proposals.length + 1 === nth) stop.abort(new Error("stopped"))
        return inner.propose(proposal)
      },
    }
    return { gate, proposals: inner.proposals, signal: stop.signal }
  }
  const asked = "Remind me to call Cleo and to call Robin"

  test("ends with what the gate had accepted, and proposes nothing more", async () => {
    const { gate, proposals, signal } = stoppedAt(1)
    const propose = createProposer(
      await proposerDeps([TWO], gate, {
        apple: { client: fakeHelper(), selection: { kind: "all" } },
      })
    )
    const outcome = await propose(asked, undefined, { signal })
    expect(proposals).toHaveLength(1)
    expect(outcome).toEqual({
      limited: false,
      body: {
        status: "proposed",
        intents: [
          {
            intentId: "int_1",
            kind: "apple.reminder_create",
            title: "Call Cleo",
            tier: "approval",
            state: "pending",
            activityHref: "/?open=done&intent=int_1",
          },
        ],
      },
    })
  })

  test("does so too when the gate refused the rest, so no second try is made", async () => {
    const accepted: GateAnswer = {
      id: "int_1",
      tier: "approval",
      state: "pending",
    }
    const { gate, signal } = stoppedAt(2, [
      accepted,
      new GateRequestError(422, "invalid_request", "no", ["$.args: no"]),
    ])
    const propose = createProposer(
      await proposerDeps([TWO, TWO], gate, {
        apple: { client: fakeHelper(), selection: { kind: "all" } },
      })
    )
    const outcome = await propose(asked, undefined, { signal })
    expect(outcome).toMatchObject({
      body: { status: "rejected", intents: [{ intentId: "int_1" }] },
    })
    expect(server?.completions()).toHaveLength(1)
  })

  test("rejects with its reason when the gate had accepted nothing", async () => {
    const { gate, signal } = stoppedAt(1, [
      new GateRequestError(422, "invalid_request", "no", ["$.args: no"]),
    ])
    const propose = createProposer(
      await proposerDeps([TWO, TWO], gate, {
        apple: { client: fakeHelper(), selection: { kind: "all" } },
      })
    )
    await expect(propose(asked, undefined, { signal })).rejects.toThrow(
      "stopped"
    )
  })

  test("hides no failure of a request nobody stopped", async () => {
    let calls = 0
    const propose = createProposer(
      await proposerDeps(
        [TWO],
        {
          propose: () =>
            ++calls === 1
              ? Promise.resolve({
                  id: "int_1",
                  tier: "approval",
                  state: "pending",
                })
              : Promise.reject(new GateUnavailableError("gone")),
        },
        { apple: { client: fakeHelper(), selection: { kind: "all" } } }
      )
    )
    await expect(propose(asked)).rejects.toMatchObject({
      name: "GateUnconfirmedError",
      cause: { message: "gone" },
    })
  })
})

describe("POST /proposals errors", () => {
  test.each([
    ["blank text", { text: "  " }],
    ["no text", {}],
    ["a seed document", { text: "Remind me", seed: "a".repeat(64) }],
  ])("%s is refused as invalid input", async (_name, body) => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([])], gate)
    const response = await post(handlerFor(deps), body)
    expect(response.status).toBe(422)
    expect((await errorOf(response)).code).toBe("invalid")
    expect(server?.completions()).toEqual([])
  })

  test("past the hourly limit the route answers rate_limited and asks no model", async () => {
    const deps = await proposerDeps([reply([])], fakeGate(), {
      limiter: createProposalLimiter({ maxProposalsPerHour: 1 }),
    })
    const handle = handlerFor(deps)
    expect(
      (await post(handle, { text: "Remind me to call Cleo" })).status
    ).toBe(200)
    const second = await post(handle, { text: "Remind me to call Cleo" })
    expect(second.status).toBe(429)
    expect(await errorOf(second)).toEqual({
      code: "rate_limited",
      message: "too many proposals this hour",
    })
    expect(server?.completions()).toHaveLength(1)
  })

  test("an unreachable gate is reported as gate_unavailable", async () => {
    const deps = await proposerDeps(
      [reply([REMINDER])],
      {
        propose: () => Promise.reject(new GateUnavailableError("down")),
      },
      { apple: { client: fakeHelper(), selection: { kind: "all" } } }
    )
    const response = await post(handlerFor(deps), {
      text: "Remind me to call Cleo",
    })
    expect(response.status).toBe(503)
    expect((await errorOf(response)).code).toBe("gate_unavailable")
  })

  test("a gate whose answer was lost is unconfirmed", async () => {
    const deps = await proposerDeps(
      [reply([REMINDER])],
      { propose: () => Promise.reject(new GateUnconfirmedError("no answer")) },
      { apple: { client: fakeHelper(), selection: { kind: "all" } } }
    )
    const response = await post(handlerFor(deps), {
      text: "Remind me to call Cleo",
    })
    expect(response.status).toBe(503)
    expect(await errorOf(response)).toEqual({
      code: "unconfirmed",
      message: "a change may have been made",
    })
  })

  test.each([
    [{ spoken: true }, true],
    [{ spoken: false }, undefined],
    [{}, undefined],
  ])("with %j the gate hears spoken: %s", async (asked, spoken) => {
    const gate = fakeGate()
    const deps = await proposerDeps([reply([REMINDER])], gate, {
      apple: { client: fakeHelper(), selection: { kind: "all" } },
    })
    await post(handlerFor(deps), {
      text: "Remind me to call Cleo",
      picks: { appleReminderList: "list-1" },
      ...asked,
    })
    expect(gate.proposals.map((proposal) => proposal.spoken)).toEqual([spoken])
  })

  test("a model that cannot be reached is busy", async () => {
    const deps = await proposerDeps([reply([])], fakeGate())
    const handle = handlerFor({
      ...deps,
      queue: () => Promise.reject(new Error("model down")),
    })
    const response = await post(handle, { text: "Remind me to call Cleo" })
    expect(response.status).toBe(503)
    expect(await errorOf(response)).toEqual({
      code: "busy",
      message: "proposing is temporarily unavailable",
    })
  })

  test("only POST is allowed", async () => {
    const deps = await proposerDeps([reply([])], fakeGate())
    const response = await handlerFor(deps)(
      new Request("http://core.test/proposals")
    )
    expect(response.status).toBe(405)
  })

  test("the route is not served when no proposer is configured", async () => {
    const response = await createApiHandler({
      profile,
      allowedHosts: ["core.test"],
    })(
      new Request("http://core.test/proposals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Remind me" }),
      })
    )
    expect(response.status).toBe(404)
  })
})
