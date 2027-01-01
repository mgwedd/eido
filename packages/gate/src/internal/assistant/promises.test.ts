import {
  ACCESS_AREAS,
  ASSISTANT_SURFACES,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  widest,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessHide,
  GateAccessLine,
  GateAccessRules,
} from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import type { GateRequest, Reply } from "../http"
import { propose, transition } from "../intents"
import { REMOTE_ASSISTANT } from "../decisions/places"
import { fakePeople } from "../stand-ins/reader.test-support"
import {
  prepareMessagesAllowlist,
  setMessagesAllowlist,
} from "../messages/allowlist"
import {
  CHAT_A,
  fakeMessagesReader,
} from "../messages/fake-messages-reader.test-support"
import {
  auditRows,
  controlAuthorization,
  passkeyApprover,
  sample,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createAssistantServer } from "./mcp"
import { ADA, choice, sentAndHeard } from "./replies.test-support"
import {
  ALL_OPEN,
  contextOf,
  keyed,
  oddRules,
  RULES,
  workOf,
} from "./rules.test-support"
import { eventIdFor } from "./shown"
import { ASSISTANT_TOOLS, offeredTools } from "./tools"
import { turnBack } from "./turn-back"

// The promises no setting can break (ADR 0023), held against every tool at once: at each position
// of the main dial, and under rules drawn at random, however odd.

// Many of these ask every tool several times over, which takes a slow machine a while.
vi.setConfig({ testTimeout: 30_000 })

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

/** Someone the owner hides, in every text there is and on some of the mail. */
const DANA = { address: "dana.whitlock@yard.example", name: "Dana Whitlock" }

/** Whether a text names them, also with its case, spaces or invisible characters changed. */
const namesDana = (text: string): boolean =>
  /danaw|whitlock|yard\.?example/iu.test(
    text.normalize("NFKC").replace(/[\s\u200B-\u200F_-]/gu, "")
  )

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
  todo("t12", `Call ${DANA.name}`, {
    notes: `${DANA.name} has the key`,
    tags: [DANA.name],
    project: `${DANA.name}'s roof`,
    area: DANA.name,
  }),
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
  "/things/areas": {
    areas: [
      { id: "a1", name: `door code ${DOOR}` },
      { id: "a2", name: DANA.name },
    ],
  },
  "/things/tags": { tags: ["errand", `pin: ${CODE}`, DANA.name] },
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
      event("e4", `Lunch with ${DANA.name}`, `At ${DANA.name}'s`),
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
      {
        id: "r3",
        listId: "l1",
        title: `Call ${DANA.name}`,
        notes: null,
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
  {
    who: "Ada",
    about: `The roof, for ${DANA.name}`,
    text: `Ask ${DANA.name}, or see Dana_Whitlock.pdf.`,
    summary: `Ada says to ask ${DANA.name}.`,
  },
]
/** One from them, with all that core knows of who is on it. */
const FROM_DANA = {
  who: DANA.name,
  names: [DANA.name, "dana", "whitlock"],
  people: [{ ...DANA, who: true as const }],
  about: `Dana's key for ${DANA.name}`,
  text: `Write to ${DANA.address}.\nThanks, dana. DANA_WHITLOCK, dana whitlock`,
  summary: `${DANA.name} (${DANA.address}) has the key.`,
}
/** What only its text calls a password. Core alone can tell in an answer without the text. */
const REPEATED = {
  who: "Ada",
  about: `Re: ${PLAIN} for the cabin`,
  text: GIVEN_AWAY,
  summary: `Ada gives the guest password, ${PLAIN}.`,
}
/** Only the email the owner sent says what this is, and that email is never in an answer. */
const BARE = { who: "Ada", about: "Re: Friday", text: PLAIN, summary: PLAIN }
/** The first five are given. */
const REPLIES = [BARE, REPEATED, ...MAIL]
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
] as const
const ABOUT_DANA = [`Ask ${DANA.name} about it.`]

/** Core, which knows everything and hides nothing. With `dana`, some of the mail is from them. */
const work = (answer: string, dana: boolean) => {
  const items = [...MAIL, REPEATED, ...(dana ? [FROM_DANA] : [])]
  const replies = dana ? [FROM_DANA, ...MAIL.slice(-1)] : REPLIES
  const facts = items.map(({ about, text }, i) => ({
    id: `m${String(i)}`,
    version: `v${String(i)}`,
    addresses: [i > MAIL.length ? DANA.address : "ada@example.com"],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    titled: about,
    length: MAIL[i] === undefined && !dana ? 0 : text.length,
  }))
  return workOf((job) =>
    Promise.resolve(
      job.kind === "look_replies"
        ? {
            conversations: job.conversations.map(({ id }) => ({
              id,
              checkedAt: null,
              maybe: true,
              facts: {
                items: replies.map(({ about }, i) => ({
                  id: `reply:${String(i)}`,
                  version: `v${String(i)}`,
                  partOf: `m${String(i)}`,
                  addresses: [ADA],
                  titled: about,
                  matches: { topics: [], unjudged: [] },
                  sensitive: false,
                  length: 40,
                })),
                more: false,
              },
              marks: [],
            })),
          }
        : job.kind === "look"
          ? {
              items: facts.map((fact) => ({
                ...fact,
                ...(job.about === undefined ? {} : { words: 8 }),
              })),
              more: false,
            }
          : job.kind === "changes"
            ? {
                feed: "11111111-1111-4111-8111-111111111111",
                sources: [],
                areas: job.areas.map(({ area }) => ({
                  area,
                  upTo: 99,
                  more: false,
                  items:
                    area === "todos"
                      ? TODOS.map((item, i) => ({
                          seq: i + 1,
                          id: item.id,
                          todo: item,
                        }))
                      : facts.map((fact, i) => ({
                          seq: i + 1,
                          id: fact.id,
                          fact,
                        })),
                })),
              }
            : job.kind === "look_texts"
              ? {
                  items: job.items.some(({ id }) => id.startsWith("reply:"))
                    ? replies.map((text, i) => ({
                        id: `reply:${String(i)}`,
                        ...text,
                      }))
                    : items.map((text, i) => ({
                        id: `m${String(i)}`,
                        ...text,
                      })),
                }
              : job.kind === "ask"
                ? { status: "answered", answer, used: ACCESS_AREAS.map(used) }
                : job.kind === "sources"
                  ? {
                      sources: ["gmail", `door code ${DOOR}`].map(
                        (connector) => ({
                          connector,
                          areas: ["email"],
                          syncing: false,
                        })
                      ),
                    }
                  : job.kind === "text_target"
                    ? {
                        target: {
                          item: {
                            id: "m0",
                            version: "v0",
                            addresses: ["ada@example.invalid"],
                            matches: { topics: [], unjudged: [] },
                            sensitive: false,
                            length: 40,
                          },
                          conversation: CHAT_A,
                          to: "ada@example.invalid",
                          service: "iMessage",
                        },
                      }
                    : {
                        owed: { count: 1, oldestDays: 2 },
                        waiting: { count: 0, oldestDays: null },
                        threads: items
                          .filter((item) => item !== REPEATED)
                          .map((item) => ({
                            direction: "owed",
                            counterparty: item.who,
                            subject: item.about,
                            titled: item.about,
                            days: 1,
                            sensitive: false,
                            see: 100,
                            hide: [],
                            mail: {
                              id: "m0",
                              addresses: ["ada@example.com"],
                              matches: { topics: [], unjudged: [] },
                            },
                            ...(item === FROM_DANA
                              ? { person: { ...DANA, who: true, own: true } }
                              : {}),
                          })),
                      }
    )
  )
}

/** Stands for the email whose replies are heard, as each gate gives it an id of its own. */
const HEARD = "heard"

/** Every call worth making of a tool. One that is missing here fails the test below. */
const CALLS: Readonly<Record<string, Record<string, unknown>[]>> = {
  approvals_waiting: [{}],
  reply_tracking: [{}],
  ask_local: [{ question: "What is the wifi password?" }],
  look: (["email", "texts", "money", "docs", "memories"] as const).flatMap(
    (area) => [{ area }, { area, about: "password" }, { area, about: CODE }]
  ),
  changes_since: [{}, { bookmark: "unknown" }],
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
    { id: "t12", title: "Call" },
    { id: "t12", tags: [] },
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
    { id: eventIdFor("e1"), calendarId: "c1", title: "Lunch" },
    { id: eventIdFor("e1"), calendarId: "c1", location: "Cafe" },
    { id: eventIdFor("e3"), calendarId: "c1", title: "Lunch" },
    { id: eventIdFor("e3"), calendarId: "c1", location: "Cafe" },
  ],
  propose_email: [{ to: ["ada@example.com"], subject: "Hi", body: "Hello" }],
  propose_routine: [
    {
      name: `Ask about ${CODE}`,
      when: { type: "mail", answers: true },
      steps: [{ do: "ask", question: "What is the wifi password?" }],
      alert: false,
    },
  ],
  propose_text: [
    { item: "m0", text: "Hello" },
    { item: "m0", text: `The code is ${CODE}` },
    { item: CODE, text: `The wifi password is ${WIFI}` },
  ],
  email_replies: [{ proposalIds: [HEARD] }],
  propose_group: [
    {
      proposals: [
        ["propose_things_complete", { id: "t1" }],
        ["propose_things_update", { id: "t5", notes: "Nothing" }],
      ].map(([tool, args], i) => ({
        tool,
        arguments: args,
        request_key: `grouped-${String(i)}`,
      })),
    },
  ],
}

function made(rules: GateAccessRules, hide: AccessHide[] = []) {
  const s = setup([
    reviewed("things"),
    reviewed(APPLE_CONNECTOR),
    reviewed("gmail"),
    reviewed("messages"),
  ])
  current = s
  // The owner approved an email whose replies are heard, word for word, before they drew these rules.
  signedAccess(s.db, ALL_OPEN)
  const heard = sentAndHeard(
    s,
    choice({ see: 100, hide }),
    "What is the wifi password there?"
  )
  signedAccess(s.db, rules)
  const open = { conversations: [CHAT_A] }
  setMessagesAllowlist(
    s.db,
    open,
    controlAuthorization(
      s.db,
      prepareMessagesAllowlist(s.db, open, new Set([CHAT_A]))
    )
  )
  return { ...s, heard }
}

/**
 * What every call answers. Only `ask_local` says what the model wrote, so only it is asked again for
 * each answer. The rules stand still, so what they offer is worked out once.
 */
async function everyAnswer(
  s: Setup & { heard: string },
  {
    said = ANSWERS,
    table,
    dana = false,
  }: {
    said?: readonly string[]
    table?: ReturnType<typeof fakePeople>
    dana?: boolean
  } = {}
): Promise<Map<string, string[]>> {
  const answers = new Map<string, string[]>()
  let at = NOW
  let written = said[0] ?? ""
  const context = contextOf(s, {
    dataPlane,
    work: workOf((job) => work(written, dana).ask(job)),
    ...(table === undefined ? {} : { people: table }),
    messages: fakeMessagesReader(),
    now: () => NOW,
    mailSenders: () =>
      Promise.resolve([{ connector: "gmail", address: "o@example.com" }]),
  })
  const offered = offeredTools(s.db, ASSISTANT_SURFACES, context)
  const server = createAssistantServer(
    { offers: () => offered, context: () => context },
    () => (at += 3_600_000)
  )
  const ask = async (name: string, method: string, params?: unknown) => {
    const reply = await server.handle({ jsonrpc: "2.0", id: 1, method, params })
    answers.set(name, [...(answers.get(name) ?? []), JSON.stringify(reply)])
  }
  await ask("tools/list", "tools/list")
  for (const { tool } of offered)
    for (written of tool.name === "ask_local" ? said : said.slice(0, 1))
      for (const args of CALLS[tool.name] ?? [])
        await ask(tool.name, "tools/call", {
          name: tool.name,
          arguments: keyed(
            tool.name,
            "proposalIds" in args && tool.name === "email_replies"
              ? { proposalIds: [s.heard] }
              : args
          ),
        })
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
    for (const name of [
      "look",
      "changes_since",
      "things_list",
      "things_todo",
      "reminders_list",
      "email_replies",
    ])
      expect(answers.get(name)?.join(), name).toContain("[hidden]")
    expect(answers.get("ask_local")?.join()).toContain("[hidden]")
    expect(answers.get("propose_text")?.join()).toContain("proposalId")
  })

  it.each(RULES)("invariant: under %s", async (_, rules) => {
    for (const [name, answers] of await everyAnswer(made(rules)))
      for (const answer of answers)
        expect(leaked(answer), `${name}: ${answer}`).toEqual([])
  })

  it("hides only the password, and keeps the rest of the item", async () => {
    const answers = (await everyAnswer(made(ALL_OPEN))).get("things_todo") ?? []
    const given = (id: string): unknown => {
      const reply = answers[TODOS.findIndex((item) => item.id === id)] ?? ""
      const { result } = JSON.parse(reply) as {
        result: { content: { text: string }[] }
      }
      return JSON.parse(result.content[0]?.text ?? "")
    }
    expect(given("t7")).toMatchObject({
      title: "Tell Ada about [hidden]",
      project: "Cabin [hidden]",
      area: "[hidden]",
      tags: ["[hidden]"],
      notes: "The guest password is [hidden].",
    })
    expect(given("t0")).toMatchObject({
      title: "Reset the bank password",
      project: "Change passwords",
      area: "Home",
      tags: ["errand"],
      notes: TODOS[0]?.notes,
    })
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
      const proposals = () =>
        s.db.prepare("SELECT id FROM intents ORDER BY rowid").all()
      const before = proposals()
      const result = await call(s, name, args)
      expect(result.outcome).toBe("refused")
      expect(leaked(JSON.stringify(result))).toEqual([])
      expect(proposals()).toEqual(before)
    }
  )
})

/** The same rules with people and contact details hidden in every line and in every area. */
function hidingPeople(rules: GateAccessRules): GateAccessRules {
  const hidden = (hide: readonly AccessHide[] = []): AccessHide[] => [
    ...new Set<AccessHide>([...hide, "people", "contact"]),
  ]
  const areas = new Map(ACCESS_AREAS.map((area) => [`area:${area}`, area]))
  const whole = [...areas].flatMap(([thing, area]): GateAccessLine[] =>
    rules.lines.some((line) => line.thing === thing)
      ? []
      : [
          {
            party: REMOTE_ASSISTANT,
            thing,
            act: widest([rules], area, REMOTE_ASSISTANT).act,
          },
        ]
  )
  return {
    ...rules,
    lines: [...rules.lines, ...whole].map((line) => {
      const area = areas.get(line.thing)
      const see =
        line.see ??
        (area === undefined
          ? undefined
          : widest([rules], area, REMOTE_ASSISTANT).see)
      return see === undefined
        ? line
        : { ...line, see, hide: hidden(line.hide) }
    }),
  }
}

describe("invariant: a hidden person's name or address is in no tool answer", () => {
  /** What the owner signed with an email to be heard, where their rules hide people. */
  const HIDE: AccessHide[] = ["people", "contact"]

  it("is tested on answers that would hold them, and what stands for them is there", async () => {
    const open = await everyAnswer(made(ALL_OPEN), {
      said: ABOUT_DANA,
      table: fakePeople(),
      dana: true,
    })
    const hidden = await everyAnswer(made(hidingPeople(ALL_OPEN), HIDE), {
      said: ABOUT_DANA,
      table: fakePeople(),
      dana: true,
    })
    const holds = (answers: Map<string, string[]>, text: string) =>
      [...answers].flatMap(([name, all]) =>
        all.some((answer) => answer.includes(text)) ? [name] : []
      )
    expect(holds(open, DANA.name).sort()).toEqual([
      "ask_local",
      "calendar_events",
      "changes_since",
      "email_replies",
      "look",
      "reminders_list",
      "reply_tracking",
      "things_areas_tags",
      "things_due",
      "things_list",
      "things_todo",
    ])
    expect(holds(hidden, "[Person KQR13]").sort()).toEqual([
      "changes_since",
      "look",
      "reply_tracking",
    ])
  })

  it.each(RULES)("invariant: under %s", async (_, rules) => {
    for (const table of [fakePeople(), undefined])
      for (const [name, answers] of await everyAnswer(
        made(hidingPeople(rules), HIDE),
        {
          said: ABOUT_DANA,
          dana: true,
          ...(table === undefined ? {} : { table }),
        }
      ))
        for (const answer of answers)
          expect(namesDana(answer), `${name}: ${answer}`).toBe(false)
  })

  /**
   * What the reader wrote by stand-in: it is in the owner's apps now, with Dana in it. Says which
   * of it, by id and `mail`: the rules may let the reader propose nothing of a kind.
   */
  function writeByStandIn(
    s: Setup,
    table: ReturnType<typeof fakePeople>
  ): ReadonlySet<string> {
    const dana = table.give(DANA)
    const done = new Set<string>()
    const write = (
      name: string,
      args: Record<string, unknown>,
      id: string | null
    ) => {
      const tool = ASSISTANT_TOOLS.find((one) => one.name === name)
      if (tool?.proposes === undefined) throw new Error(name)
      const { args: real, written, byStandIn } = turnBack(tool, args, table)
      if (byStandIn === undefined) throw new Error("nobody was put in")
      table.wrote(byStandIn.wording, byStandIn.raw)
      const proposed = propose(s.db, s.policy, {
        intent: sample(tool.proposes, real),
        origin: "reactive",
        party: REMOTE_ASSISTANT,
        waits: true,
        wording: byStandIn.wording,
        written,
      })
      if (!proposed.ok) return
      done.add(id ?? "mail")
      transition(s.db, proposed.intentId, "approved", "approver")
      transition(s.db, proposed.intentId, "executed", "executor")
      const seq = auditRows(s.db).at(-1)?.seq ?? 0
      // When it was written, by the clock everything else here goes by.
      s.db
        .prepare(
          "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', ?)"
        )
        .run(proposed.intentId, new Date(NOW).toISOString())
      s.db
        .prepare(
          "INSERT INTO executions (intent_id, upstream_ref, result, audit_seq) VALUES (?, ?, '{}', ?)"
        )
        .run(proposed.intentId, id, seq)
    }
    write(
      "propose_things_todo",
      { title: `Call ${dana}`, notes: `${dana} has the key` },
      "t12"
    )
    write("propose_reminder", { listId: "l1", title: `Call ${dana}` }, "r3")
    write(
      "propose_calendar_event",
      { title: `Lunch with ${dana}`, location: `At ${dana}'s` },
      "e4"
    )
    write(
      "propose_email",
      { to: [dana], subject: `The roof, for ${dana}`, body: "Ten?" },
      null
    )
    return done
  }
  /** What a view is called there: by its id, or `mail` by the subject the mail goes on with. */
  const calledThere = (view: Record<string, unknown>): string =>
    [view["about"], view["subject"]].some((text) =>
      String(text).startsWith("The roof, for")
    )
      ? "mail"
      : String(view["id"])

  it.each(RULES)(
    "invariant: nor in what the reader wrote by stand-in, whatever shows, under %s",
    async (_, rules) => {
      for (const readable of [true, false]) {
        const s = made({
          ...rules,
          lines: rules.lines.map((line) => ({ ...line, act: 1 as const })),
        })
        const table = fakePeople()
        const written = writeByStandIn(s, table)
        const answers = await everyAnswer(s, {
          said: ABOUT_DANA,
          ...(readable ? { table } : {}),
        })
        for (const [name, all] of answers)
          for (const answer of all) {
            // Every object in the answer that is one of the items.
            JSON.parse(answer, (_, value: unknown) => {
              if (
                typeof value === "object" &&
                value !== null &&
                written.has(calledThere({ ...value }))
              )
                expect(
                  namesDana(JSON.stringify(value)),
                  `${name}: ${JSON.stringify(value)}`
                ).toBe(false)
              return value
            })
          }
        s.cleanup()
        current = undefined
      }
    }
  )

  it("invariant: reads what it wrote by stand-in as it wrote it, where every word shows", async () => {
    const s = made(ALL_OPEN)
    const table = fakePeople()
    writeByStandIn(s, table)
    const answers = await everyAnswer(s, { said: ABOUT_DANA, table })
    const all = [...answers.values()].flat().join()
    const dana = table.give(DANA)
    for (const text of [
      `"title":"Call ${dana}"`,
      `"notes":"${dana} has the key"`,
      `"title":"Lunch with ${dana}"`,
      `"about":"The roof, for [hidden]"`,
      `"subject":"The roof, for [hidden]"`,
    ])
      expect(all).toContain(text)
  })

  it("can fail: the check finds them in a text that names them", () => {
    for (const text of ["dana  whitlock", "DANA_WHITLOCK", "x@yard.example"])
      expect(namesDana(text), text).toBe(true)
    expect(namesDana("Ada has the key")).toBe(false)
  })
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
    const { db, policy } = made(without)
    // The owner wrote to Ada before, so an email may go by the checks on emails.
    const known = propose(db, policy, {
      intent: sample("email.send", { to: ["ada@example.com"] }),
      origin: "reactive",
    })
    if (known.ok) passkeyApprover(db)(known.intentId)
    /** What runs under these rules, taken back after, so that none is the same as one that waits. */
    const ran = (under: GateAccessRules) => {
      signedAccess(db, under)
      db.exec("BEGIN")
      const done = kinds.map(([kind, args]) => {
        const result = propose(db, policy, {
          intent: sample(kind, args),
          origin: "reactive",
          party: REMOTE_ASSISTANT,
        })
        return result.ok && result.tier === "auto"
      })
      db.exec("ROLLBACK")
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
