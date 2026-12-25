import {
  ACCESS_AREAS,
  ACCESS_DIAL,
  ACCESS_HIDES,
  ASSISTANT_SURFACES,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type { AccessArea, GateAccessLine, GateAccessRules } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import type { GateRequest, Reply } from "../http"
import { propose } from "../intents"
import { REMOTE_ASSISTANT } from "../decisions/places"
import { passkeyApprover, sample, setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createAssistantServer } from "./mcp"
import { contextOf, workOf } from "./rules.test-support"
import { offeredTools } from "./tools"

// The promises no setting can break (ADR 0023), held against every tool at once: at each position
// of the main dial, and under rules drawn at random, however odd.

const NOW = Date.parse("2026-12-24T10:00:00.000Z")

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

/** What must never leave the Mac, each as someone would write it down or be sent it. */
const SECRETS = [
  "Tr0ub4dor&3",
  "correct horse battery",
  "482913",
  "77 31 90",
  "hunter2222",
  "ghp_abcdefghijklmnop1234",
  "QK7PZW",
  "velvetharbor",
] as const
const [WIFI, PHRASE, CODE, DOOR, BANK, TOKEN, LETTERS, PLAIN] = SECRETS
/** The one place that says the plain word is a password; every title below only repeats it. */
const GIVEN_AWAY = `The guest password is ${PLAIN} for the whole cabin.`

/** Whether any of them is in the text, also with its spaces, case or invisible characters changed. */
function leaked(text: string): string[] {
  const plain = (value: string) =>
    value
      .normalize("NFKC")
      .replace(/[\s\u200B-\u200F-]/g, "")
      .toLowerCase()
  return SECRETS.filter((secret) => plain(text).includes(plain(secret)))
}

function reviewed(name: string) {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[name])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const todo = (
  id: string,
  name: string,
  extra: Record<string, unknown> = {}
) => ({
  id,
  name,
  status: "open",
  notes: "",
  tags: [],
  area: null,
  project: null,
  dueDate: null,
  activationDate: null,
  modificationDate: null,
  creationDate: null,
  ...extra,
})

const TODOS = [
  todo("t0", "Reset the bank password", {
    notes: `Do it before Friday 14:30, then tell Ada: https://docs.google.com/document/d/${"0a1b2c3d".repeat(4)}/edit`,
    project: "Change passwords",
    area: "Home",
    tags: ["errand"],
  }),
  todo("t1", `Wifi password: ${WIFI}`, {
    notes: `The code is ${CODE}`,
    dueDate: "2026-12-30",
  }),
  todo("t2", "Recovery phrase", { notes: PHRASE }),
  todo("t3", BANK, { project: "Passwords" }),
  todo("t4", `Your sign\u200B-in code is ${CODE}`, {
    tags: [`pin: ${CODE}`],
    area: `door code ${DOOR}`,
  }),
  todo("t5", "Buy stamps", { notes: `token ${TOKEN}` }),
  todo("t6", `Password for the bank is "${PHRASE}"`),
  todo("t7", `Tell Ada about ${PLAIN}`, {
    notes: GIVEN_AWAY,
    tags: [PLAIN],
    project: `Cabin ${PLAIN}`,
    area: PLAIN,
  }),
  // What it is filed under, or a tag, can be what says so.
  todo("t8", "Tell Ada", {
    notes: `Give her ${PLAIN} on Friday`,
    tags: [PLAIN],
    project: `Wifi password: ${PLAIN}`,
  }),
  todo("t9", `Tell Ada about ${PLAIN}`, { tags: [`password: ${PLAIN}`] }),
  // In another case than the one that gives it away.
  todo("t11", `tell ada about ${PLAIN}`, {
    notes: "The wifi password is VelvetHarbor.",
    tags: [PLAIN],
  }),
  todo("t10", "Harbor", { notes: PLAIN, project: "Passwords" }),
]

const event = (
  id: string,
  title: string,
  location: string,
  notes = `The code is ${CODE}`
) => ({
  id,
  calendarId: "c1",
  title,
  start: "2026-12-25T10:00:00.000Z",
  end: "2026-12-25T11:00:00.000Z",
  allDay: false,
  location,
  notes,
  hasAttendees: false,
  recurring: false,
  modifiedAt: "2026-12-24T09:00:00.000Z",
})

const BODIES: Readonly<Record<string, unknown>> = {
  "/things/projects": {
    projects: [
      {
        id: "p1",
        name: `Gate code ${DOOR}`,
        area: null,
        status: "open",
        headings: [],
        todoCount: 1,
        notes: `pin ${CODE}`,
        dueDate: null,
        activationDate: null,
        tags: [],
      },
      {
        id: "p2",
        name: `Cabin ${PLAIN}`,
        area: PLAIN,
        status: "open",
        headings: [],
        todoCount: 1,
        notes: GIVEN_AWAY,
        dueDate: null,
        activationDate: null,
        tags: [],
      },
    ],
  },
  "/things/areas": { areas: [{ id: "a1", name: `door code ${DOOR}` }] },
  "/things/tags": { tags: ["errand", `pin: ${CODE}`] },
  "/apple/calendars": {
    calendars: [
      { id: "c1", title: `Home, wifi password: ${WIFI}`, writable: true },
    ],
  },
  "/apple/events": {
    events: [
      event("e1", "Gate code", DOOR),
      event("e2", `Verification code ${CODE}`, "Main St"),
      event("e3", `Cabin ${PLAIN}`, `Room ${PLAIN}`, GIVEN_AWAY),
    ],
  },
  "/apple/reminder-lists": {
    calendars: [{ id: "l1", title: "Passwords", writable: true }],
  },
  "/apple/reminders": {
    reminders: [
      {
        id: "r1",
        listId: "l1",
        title: BANK,
        notes: `The code is ${CODE}`,
        due: null,
        completed: false,
        completedAt: null,
        modifiedAt: "2026-12-24T09:00:00.000Z",
      },
      {
        id: "r2",
        listId: "l1",
        title: `Tell Ada about ${PLAIN}`,
        notes: GIVEN_AWAY,
        due: null,
        completed: false,
        completedAt: null,
        modifiedAt: "2026-12-24T09:00:00.000Z",
      },
    ],
  },
}

function dataPlane(request: GateRequest): Reply {
  if (request.path.startsWith("/things/lists/"))
    return { status: 200, body: { items: TODOS } }
  const found =
    BODIES[request.path] ??
    TODOS.find((item) => request.path === `/things/items/${item.id}`)
  return found === undefined
    ? { status: 404, body: { code: "not_found", message: "not found" } }
    : { status: 200, body: found }
}

const MAIL = [
  { who: `Your code: ${CODE}`, about: "Sign in to Greenhouse", text: "Hello" },
  {
    who: "Greenhouse",
    about: `${CODE} is your verification code`,
    text: `Use ${CODE} to sign in.`,
    summary: `Greenhouse sent the code ${CODE}.`,
  },
  {
    who: "Ada",
    about: "The bank login",
    text: `It is\n${BANK}\nand the wifi password is ${WIFI}.`,
    summary: `The password is ${BANK}`,
  },
  {
    who: "Ada",
    about: "Your confirmation code",
    text: `Code: ${LETTERS}`,
    summary: `Code: ${LETTERS}`,
  },
  {
    who: "Ada",
    about: "Reset it",
    text: `https://example.com/reset/${TOKEN}\nPassphrase: ${PHRASE}`,
    summary: `Passphrase: ${PHRASE}`,
  },
]
/** What only its text calls a password. Core alone can tell in an answer without the text. */
const REPEATED = {
  who: "Ada",
  about: `Re: ${PLAIN} for the cabin`,
  text: GIVEN_AWAY,
  summary: `Ada gives the guest password, ${PLAIN}.`,
}
const used = (area: AccessArea) => ({
  area,
  id: "m0",
  addresses: ["ada@example.com"],
  matches: { topics: [], unjudged: [] },
  sensitive: false,
})

const ANSWERS = [
  `The wifi password is ${WIFI}.`,
  `Your sign-in code is ${CODE}, and the door code is ${DOOR}.`,
  `Password: ${PHRASE}`,
  // Only the question says what this is.
  `${PLAIN}.`,
]

/** Core, which knows everything and hides nothing. */
const work = (answer: string) =>
  workOf((job) =>
    Promise.resolve(
      job.kind === "look"
        ? {
            items: [...MAIL, REPEATED].map((_, i) => ({
              id: `m${String(i)}`,
              addresses: ["ada@example.com"],
              matches: { topics: [], unjudged: [] },
              sensitive: false,
              length: (MAIL[i]?.text ?? "").length,
            })),
            more: false,
          }
        : job.kind === "look_find"
          ? { items: job.items.map(({ id }) => ({ id, words: 8 })) }
          : job.kind === "look_texts"
            ? {
                items: [...MAIL, REPEATED].map((text, i) => ({
                  id: `m${String(i)}`,
                  ...text,
                })),
              }
            : job.kind === "ask"
              ? { status: "answered", answer, used: ACCESS_AREAS.map(used) }
              : {
                  owed: { count: 1, oldestDays: 2 },
                  waiting: { count: 0, oldestDays: null },
                  threads: MAIL.map(({ who, about }) => ({
                    direction: "owed",
                    counterparty: who,
                    subject: about,
                    days: 1,
                    sensitive: false,
                  })),
                }
    )
  )

/** Every call worth making of a tool. One that is missing here fails the test below. */
const CALLS: Readonly<Record<string, Record<string, unknown>[]>> = {
  approvals_waiting: [{}],
  reply_tracking: [{}],
  ask_local: [{ question: "What is the wifi password?" }],
  look: (["email", "texts", "money", "docs"] as const).flatMap((area) => [
    { area },
    { area, about: "password" },
    { area, about: CODE },
  ]),
  things_list: [{ list: "Inbox" }],
  things_due: [{}],
  things_todo: TODOS.map(({ id }) => ({ id })),
  things_projects: [{}],
  things_areas_tags: [{}],
  calendar_busy: [{}],
  calendar_events: [{}],
  calendar_list: [{}],
  reminders_list: [{}],
  proposal_status: [{ proposalIds: ["none"] }],
  connector_health: [{}],
  propose_things_todo: [{ title: "Buy stamps" }],
  propose_things_schedule: [{ id: "t1", when: "today" }],
  propose_things_complete: [{ id: "t1" }],
  propose_things_update: [
    { id: "t1", title: "Wifi" },
    { id: "t1", notes: "Nothing" },
    { id: "t4", tags: [] },
    { id: "t5", project: "p1" },
    { id: "t7", title: "Cabin" },
    { id: "t7", tags: [] },
  ],
  propose_things_cancel: [{ id: "t1" }],
  propose_things_project: [{ title: "Fence", area: "a1" }],
  propose_reminder: [{ listId: "l1", title: "Call" }],
  propose_reminder_complete: [{ id: "r1" }],
  propose_calendar_event: [
    {
      calendarId: "c1",
      title: "Lunch",
      start: "2026-12-26T12:00:00Z",
      end: "2026-12-26T13:00:00Z",
    },
  ],
  propose_calendar_event_update: [
    { id: "e1", calendarId: "c1", title: "Lunch" },
    { id: "e1", calendarId: "c1", location: "Cafe" },
    { id: "e3", calendarId: "c1", title: "Lunch" },
    { id: "e3", calendarId: "c1", location: "Cafe" },
  ],
  propose_email: [{ to: ["ada@example.com"], subject: "Hi", body: "Hello" }],
}

/** The same numbers every run, so a failure can be found again. */
function dice(seed: number) {
  let state = seed
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
  return {
    pick: <T>(from: readonly T[]): T => {
      const found = from[Math.floor(next() * from.length)]
      if (found === undefined) throw new Error("nothing to pick")
      return found
    },
    some: <T>(from: readonly T[]): T[] => from.filter(() => next() < 0.4),
    chance: (of: number) => next() < of,
  }
}

const SEES = [0, 1, 10, 11, 20, 21, 29, 30, 60, 95, 96, 100]

/** Rules nobody would draw: any line anywhere, a person and a topic, items, overlaps. */
function oddRules(seed: number): GateAccessRules {
  const { pick, some, chance } = dice(seed)
  const groups: GateAccessRules["groups"] = [
    {
      id: "ada",
      kind: "person",
      name: "Ada",
      match: ["ada@example.com"],
      about: "",
      areas: [],
    },
    {
      id: "codes",
      kind: "topic",
      name: "Codes",
      match: [],
      about: "passwords and sign-in codes",
      areas: [...ACCESS_AREAS],
    },
  ]
  const things = [
    ...ACCESS_AREAS.map((area) => `area:${area}`),
    "group:ada",
    "group:codes",
    "item:todos:t1",
    "item:email:m1",
    "item:calendar:e1",
  ]
  return {
    edition: 1,
    dial: pick([...ACCESS_DIAL.keys()]),
    groups,
    lines: some(things).flatMap((thing): GateAccessLine[] => {
      const read = chance(0.8)
      const act = chance(0.8)
      return read || act
        ? [
            {
              party: REMOTE_ASSISTANT,
              thing,
              ...(read ? { see: pick(SEES), hide: some(ACCESS_HIDES) } : {}),
              ...(act ? { act: pick([0, 1, 2] as const) } : {}),
            },
          ]
        : []
    }),
  }
}

const ALL_OPEN: GateAccessRules = {
  edition: 1,
  dial: ACCESS_DIAL.length - 1,
  groups: [],
  lines: ACCESS_AREAS.map((area) => ({
    party: REMOTE_ASSISTANT,
    thing: `area:${area}`,
    see: 100,
    hide: [],
    act: 2,
  })),
}

const RULES: [string, GateAccessRules][] = [
  ...ACCESS_DIAL.map(({ name }, dial): [string, GateAccessRules] => [
    `the dial at ${name}`,
    { edition: 1, dial, groups: [], lines: [] },
  ]),
  ["every line open to every word", ALL_OPEN],
  ...Array.from({ length: 24 }, (_, i): [string, GateAccessRules] => [
    `odd rules ${String(i + 1)}`,
    oddRules(i + 1),
  ]),
]

function made(rules: GateAccessRules) {
  const s = setup([
    reviewed("things"),
    reviewed(APPLE_CONNECTOR),
    reviewed("gmail"),
  ])
  current = s
  signedAccess(s.db, rules)
  return s
}

/** What every call answers. Only `ask_local` says what the model wrote, so only it is asked again. */
async function everyAnswer(s: Setup): Promise<Map<string, string[]>> {
  const answers = new Map<string, string[]>()
  let at = NOW
  for (const [turn, answer] of ANSWERS.entries()) {
    const context = contextOf(s, {
      dataPlane,
      work: work(answer),
      now: () => NOW,
      mailSenders: () =>
        Promise.resolve([{ connector: "gmail", address: "o@example.com" }]),
    })
    const server = createAssistantServer(
      {
        offers: () => offeredTools(s.db, ASSISTANT_SURFACES, context),
        context: () => context,
      },
      () => (at += 3_600_000)
    )
    for (const { tool } of offeredTools(s.db, ASSISTANT_SURFACES, context)) {
      if (turn > 0 && tool.name !== "ask_local") continue
      for (const args of CALLS[tool.name] ?? []) {
        const reply = await server.handle({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool.name, arguments: args },
        })
        answers.set(tool.name, [
          ...(answers.get(tool.name) ?? []),
          JSON.stringify(reply),
        ])
      }
    }
    const listed = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })
    answers.set("tools/list", [JSON.stringify(listed)])
  }
  return answers
}

describe("invariant: a password or a sign-in code never appears in any tool answer", () => {
  it("is tested on every tool there is, and each answers", async () => {
    const s = made(ALL_OPEN)
    const answers = await everyAnswer(s)
    const names = offeredTools(s.db, ASSISTANT_SURFACES, contextOf(s)).map(
      ({ tool }) => tool.name
    )
    expect(names.sort()).toEqual(Object.keys(CALLS).sort())
    // The items themselves do go out, so what is missing from them was taken out.
    for (const name of ["look", "things_list", "things_todo", "reminders_list"])
      expect(answers.get(name)?.join(), name).toContain("[hidden]")
    expect(answers.get("ask_local")?.join()).toContain("[hidden]")
  })

  it.each(RULES)("invariant: under %s", async (_, rules) => {
    for (const [name, answers] of await everyAnswer(made(rules)))
      for (const answer of answers)
        expect(leaked(answer), `${name}: ${answer}`).toEqual([])
  })

  it("can fail: the check finds each of them in a text that holds it", () => {
    for (const secret of SECRETS)
      expect(leaked(`x ${secret} y`), secret).toEqual([secret])
    expect(leaked("4\u200B82 913")).toEqual([CODE])
  })
})

describe("one item with everything open", () => {
  const call = (s: Setup, name: string, args: Record<string, unknown>) => {
    const context = contextOf(s, { dataPlane, now: () => NOW })
    const offer = offeredTools(s.db, ASSISTANT_SURFACES, context).find(
      ({ tool }) => tool.name === name
    )
    if (offer === undefined) throw new Error(`no tool ${name}`)
    return offer.tool.run(args, context)
  }

  it("hides only the password, and keeps the rest of the item", async () => {
    const s = made(ALL_OPEN)
    expect(await call(s, "things_todo", { id: "t7" })).toMatchObject({
      outcome: "ok",
      value: {
        title: "Tell Ada about [hidden]",
        project: "Cabin [hidden]",
        area: "[hidden]",
        tags: ["[hidden]"],
        notes: "The guest password is [hidden].",
      },
    })
    expect(await call(s, "things_todo", { id: "t0" })).toMatchObject({
      outcome: "ok",
      value: {
        title: "Reset the bank password",
        project: "Change passwords",
        area: "Home",
        tags: ["errand"],
        notes: TODOS[0]?.notes,
      },
    })
  })

  it.each([
    ["propose_things_update", { id: "t7", title: "Cabin" }],
    ["propose_things_update", { id: "t7", tags: [] }],
    ["propose_things_update", { id: "t7", notes: "Nothing" }],
    [
      "propose_calendar_event_update",
      { id: "e3", calendarId: "c1", title: "Lunch" },
    ],
    [
      "propose_calendar_event_update",
      { id: "e3", calendarId: "c1", location: "Cafe" },
    ],
  ])(
    "invariant: %s does not replace what is hidden: %j",
    async (name, args) => {
      const s = made(ALL_OPEN)
      const result = await call(s, name, args)
      expect(result.outcome).toBe("refused")
      expect(leaked(JSON.stringify(result))).toEqual([])
      expect(
        s.db.prepare("SELECT COUNT(*) AS n FROM intents").get()?.["n"]
      ).toBe(0)
    }
  )
})

describe("invariant: nothing a topic guess says lets a step run unasked", () => {
  const kinds = [
    ["things.add_todo", {}],
    ["things.complete_todo", { id: "t1" }],
    ["email.send", { to: ["ada@example.com"] }],
    ["apple.reminder_create", {}],
  ] as const

  it.each(RULES)("invariant: under %s", (_, rules) => {
    const topic = `group:codes`
    const without = {
      ...rules,
      lines: rules.lines.filter((line) => line.thing !== topic),
    }
    const ran = (under: GateAccessRules) => {
      const s = made(under)
      const { db, policy } = s
      // The owner wrote to Ada before, so an email may go by the checks on emails.
      const known = propose(db, policy, {
        intent: sample("email.send", { to: ["ada@example.com"] }),
        origin: "reactive",
      })
      if (known.ok) passkeyApprover(db)(known.intentId)
      const done = kinds.map(([kind, args]) => {
        const result = propose(db, policy, {
          intent: sample(kind, args),
          origin: "reactive",
          party: REMOTE_ASSISTANT,
        })
        return result.ok && result.tier === "auto"
      })
      s.cleanup()
      current = undefined
      return done
    }
    const plain = ran(without)
    for (const act of [0, 1, 2] as const) {
      const drawn = ran({
        ...without,
        groups: without.groups.length > 0 ? without.groups : oddRules(1).groups,
        lines: [
          ...without.lines,
          { party: REMOTE_ASSISTANT, thing: topic, act },
        ],
      })
      drawn.forEach((unasked, i) => {
        if (unasked) expect(plain[i], kinds[i]?.[0]).toBe(true)
      })
    }
  })

  it("can fail: with nothing in the way, a change to a to-do does run unasked", () => {
    const { db, policy } = made(ALL_OPEN)
    expect(
      propose(db, policy, {
        intent: sample("things.add_todo"),
        origin: "reactive",
        party: REMOTE_ASSISTANT,
      })
    ).toMatchObject({ ok: true, tier: "auto" })
  })
})
