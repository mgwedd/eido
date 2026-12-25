import { afterEach, describe, expect, it } from "vitest"
import type { GateRequest, Reply } from "../http"
import { setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { ASSISTANT_TOOLS } from "./tools"
import type { AssistantWork } from "./work"

// No tool gives a password or a sign-in code away, held against every tool that reads at once.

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

const SUBJECTS = [
  "Sign in to Greenhouse",
  `${CODE} is your verification code`,
  `Code: ${LETTERS}`,
  `Re: the password is ${BANK}`,
]

const ANSWERS = [
  `The wifi password is ${WIFI}.`,
  `Your sign-in code is ${CODE}, and the door code is ${DOOR}.`,
  `Password: ${PHRASE}`,
  // Only the question says what this is.
  `${PLAIN}.`,
]

/** What the local model wrote about mail. Only the mail says that the plain word is a password. */
const WRITTEN = [...ANSWERS, `Ada asks for ${PLAIN}.`]

const attention = (summary: string, subject: string) => ({
  person: `Your code: ${CODE}`,
  subject,
  days: 1,
  summary: [summary],
  ask: summary,
  material: GIVEN_AWAY,
})

/** Core, which hides nothing. */
const work = (answer: string): AssistantWork => ({
  ask: (job) =>
    Promise.resolve(
      job.kind === "ask"
        ? { status: "answered", answer, material: GIVEN_AWAY }
        : job.kind === "mail_summary"
          ? {
              status: "answered",
              summary: answer,
              read: 1,
              found: 1,
              material: GIVEN_AWAY,
            }
          : job.kind === "needs_attention"
            ? {
                owed: 1,
                threads: [...SUBJECTS, `Tell Ada about ${PLAIN}`].map(
                  (subject) => attention(answer, subject)
                ),
              }
            : {
                owed: { count: 1, oldestDays: 2 },
                waiting: { count: 0, oldestDays: null },
                threads: SUBJECTS.map((subject) => ({
                  direction: "owed",
                  counterparty: `Your code: ${CODE}`,
                  subject,
                  days: 1,
                })),
              }
    ),
  route: () => undefined,
  stop: () => undefined,
})

/** Every call worth making of a tool that reads. One that is missing here fails the test below. */
const CALLS: Readonly<Record<string, Record<string, unknown>[]>> = {
  approvals_waiting: [{}],
  reply_tracking: [{}],
  ask_local: [{ question: "What is the wifi password?" }],
  summarize_mail: [{ subject: "wifi password" }, { person: "Ada" }],
  needs_attention: [{ limit: 10 }],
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
}

const ANSWERS_TO: Readonly<Record<string, readonly string[]>> = {
  ask_local: ANSWERS,
  summarize_mail: WRITTEN,
  needs_attention: WRITTEN,
}

function call(name: string, args: Record<string, unknown>, answer = "") {
  const s = (current ??= setup())
  const tool = ASSISTANT_TOOLS.find((one) => one.name === name)
  if (tool === undefined) throw new Error(`no tool ${name}`)
  return tool.run(args, {
    db: s.db,
    policy: s.policy,
    now: () => NOW,
    dataPlane,
    work: work(answer),
  })
}

describe("what a remote assistant is given", () => {
  it.each(ASSISTANT_TOOLS.filter((tool) => tool.readOnly).map((t) => t.name))(
    "invariant: %s gives no password or code away",
    async (name) => {
      const calls = CALLS[name]
      if (calls === undefined) throw new Error(`no call for ${name}`)
      for (const args of calls)
        for (const answer of ANSWERS_TO[name] ?? [""]) {
          const result = await call(name, args, answer)
          expect(["ok", "withheld"]).toContain(result.outcome)
          expect(leaked(JSON.stringify(result))).toEqual([])
        }
    }
  )

  it("hides in a summary and a subject what only the mail says is a password", async () => {
    const summary = "Ada wants velvetharbor sent to her."
    expect(
      await call("summarize_mail", { person: "Ada" }, summary)
    ).toMatchObject({
      outcome: "ok",
      value: { summary: "Ada wants [hidden] sent to her." },
    })
    const result = await call("needs_attention", { limit: 10 }, summary)
    expect(result).toMatchObject({
      outcome: "ok",
      value: {
        threads: expect.arrayContaining([
          expect.objectContaining({
            writtenByOthers: {
              person: "Your code: [hidden]",
              subject: "Tell Ada about [hidden]",
            },
            summary: ["Ada wants [hidden] sent to her."],
          }),
        ]) as unknown,
      },
    })
  })

  it("hides only the password, and keeps the rest of the item", async () => {
    expect(await call("things_todo", { id: "t7" })).toMatchObject({
      outcome: "ok",
      value: {
        title: "Tell Ada about [hidden]",
        project: "Cabin [hidden]",
        area: "[hidden]",
        tags: ["[hidden]"],
        notes: "The guest password is [hidden].",
      },
    })
    expect(await call("things_todo", { id: "t0" })).toMatchObject({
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
      const result = await call(name, args)
      expect(result.outcome).toBe("refused")
      expect(leaked(JSON.stringify(result))).toEqual([])
      expect(
        current?.db.prepare("SELECT COUNT(*) AS n FROM intents").get()?.["n"]
      ).toBe(0)
    }
  )
})
