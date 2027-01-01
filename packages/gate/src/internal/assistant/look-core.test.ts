import { fork } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import type {
  AccessHide,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
  GateMessagesPeople,
  MessagesMessage,
} from "@eido/schemas"
import { fakePeople } from "../stand-ins/reader.test-support"
import { setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { look } from "./look"
import { contextOf, workOf } from "./rules.test-support"
import { sensitiveWords } from "../sensitivity"
import { workAccess } from "./work"

// `look` with core's own half behind it, which runs as a process of its own as it does in eido: what
// an assistant learns of texts it is not given, by asking in many ways and comparing whole answers.
// Every person, number and message is made up.

// Each answer is a few messages between two processes, and one test compares over fifty.
vi.setConfig({ testTimeout: 60_000 })

const CORE = fileURLToPath(new URL("../../../../core/", import.meta.url))
const MIRA = "+15555550123"
const TOBIN = "tobin@example.invalid"
const DANA = "+15555550142"
const KIT = "+15555550177"

let core: ChildProcess | undefined
beforeAll(() => {
  core = fork("src/access/look-jobs.test-support.ts", {
    cwd: CORE,
    execArgv: [
      "--disable-warning=ExperimentalWarning",
      "--import",
      "./src/ts-hooks.ts",
    ],
  })
})
afterAll(() => core?.kill())
let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

const toCore = (message: Record<string, unknown>): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const ended = () => reject(new Error("core ended"))
    core?.once("exit", ended)
    core?.once("message", (answer) => {
      core?.off("exit", ended)
      resolve(answer)
    })
    core?.send(message)
  })

type Chat = {
  id: string
  people: Record<string, string | null>
  /** Who wrote what on which day of January, by handle; the owner where it is empty. */
  said: [day: number, by: string, body: string][]
}
const direct = (handle: string, name: string, said: Chat["said"]): Chat => ({
  id: `iMessage;-;${handle}`,
  people: { [handle]: name },
  said,
})

const LUNCH = direct(MIRA, "Mira Holt", [
  [9, MIRA, "is lunch at noon?"],
  [7, "", "the ladder is back"],
])
const HOUSE = direct(TOBIN, "Tobin Vane", [[6, TOBIN, "lunch was good"]])
const CLOSED = [
  direct(DANA, "Dana Peck", [
    [9, DANA, "the marriage is over, lunch then?"],
    [8, "", "peter called about the lunch"],
    [5, DANA, "lunch"],
  ]),
  {
    id: "iMessage;+;chat5550100",
    people: { [MIRA]: "Mira Holt", [DANA]: "Dana Peck" },
    said: [
      [9, MIRA, "lunch for all, says the marriage office"],
    ] as Chat["said"],
  },
  {
    id: "iMessage;+;chat5550101",
    people: { [MIRA]: "Mira Holt", [KIT]: "Kit Marsh", [DANA]: "Dana Peck" },
    // Dana only reads along.
    said: [
      [9, KIT, "lunch and a marriage"],
      [4, MIRA, "peter"],
    ] as Chat["said"],
  },
]

async function hold(chats: readonly Chat[]): Promise<void> {
  const messages = chats.flatMap(({ id, said }) =>
    said.map(([day, by, body], i): MessagesMessage => ({
      rowid: 1,
      guid: `${id}-${String(day)}-${String(i)}`,
      chat: id,
      service: "iMessage",
      ...(by === "" ? {} : { sender: by }),
      fromMe: by === "",
      sentAt: `2030-01-0${String(day)}T09:0${String(i)}:00.000Z`,
      content: { kind: "text", text: body },
      attachments: [],
    }))
  )
  await toCore({
    page: {
      choice: "a".repeat(64),
      conversations: chats.map(({ id }) => id),
      messages,
      nextCursor: { rowid: 1, changedAt: "0" },
      more: false,
    },
    people: {
      names: "known",
      people: chats.map(({ id, people }) => ({
        conversation: id,
        group: Object.keys(people).length > 1,
        title: null,
        service: "iMessage",
        participants: Object.entries(people).map(([handle, name]) => ({
          handle,
          name,
        })),
      })),
    } satisfies GateMessagesPeople,
  })
}

const line = (
  thing: string,
  see: number,
  hide: AccessHide[] = []
): GateAccessLine => ({ party: "claude", thing, see, hide })
const person = (id: string, match: string): GateAccessGroup => ({
  id,
  kind: "person",
  name: id,
  match: [match],
  about: "",
  areas: [],
})
const groups = [person("mira", MIRA), person("dana", DANA)]

async function asked(
  rules: Partial<GateAccessRules>,
  args: { about?: string; limit?: number; days?: number } = {}
): Promise<Record<string, unknown>> {
  current?.cleanup()
  const s = setup()
  current = s
  signedAccess(s.db, { groups, ...rules })
  const context = contextOf(s, {
    work: workOf((job) =>
      toCore({
        poll: {
          jobs: [{ id: randomUUID(), job }],
          access: workAccess(
            context.access().layers,
            sensitiveWords(s.policy.sensitivity)
          ),
        },
      })
    ),
  })
  const result = await look({ area: "texts", ...args }, context)
  if (result.outcome !== "ok") throw new Error(JSON.stringify(result))
  return result.value
}
/** A thread from this sender that the owner owes an answer to. */
const owedThread = (thread: string, from: string, day: number) => ({
  thread,
  mails: [
    {
      from,
      subject: `The ${thread}`,
      body: `Can you answer about the ${thread}?`,
      date: `2030-01-0${String(day)}T08:00:00.000Z`,
    },
  ],
})

/** What needs the owner (#1460): the owed mail, summed up, under these rules. */
async function needsOwner(
  threads: readonly ReturnType<typeof owedThread>[]
): Promise<Record<string, unknown>[]> {
  await toCore({ threads })
  current?.cleanup()
  const s = setup()
  current = s
  signedAccess(s.db, {
    groups: [person("shut", "dov.pellam@example.invalid")],
    lines: [
      line("area:email", 30, ["people", "contact"]),
      line("group:shut", 0),
    ],
  })
  const context = contextOf(s, {
    people: fakePeople(),
    work: workOf((job) =>
      toCore({
        poll: {
          jobs: [{ id: randomUUID(), job }],
          access: workAccess(
            context.access().layers,
            sensitiveWords(s.policy.sensitivity)
          ),
        },
      })
    ),
  })
  const result = await look({ area: "email", owed: true }, context)
  if (result.outcome !== "ok") throw new Error(JSON.stringify(result))
  return itemsOf(result.value)
}

const itemsOf = (answer: Record<string, unknown>) =>
  answer["items"] as Record<string, unknown>[]

const SEARCHES = [
  undefined,
  "lunch",
  "lunch marriage",
  "lunch divorce",
  "mira",
  "mira peter",
  "mira dana",
  "dana peck",
  "5555550142",
]

describe("what the owner closed", () => {
  it.each([
    ["every word", { lines: [line("area:texts", 100), line("group:dana", 0)] }],
    [
      "who and when",
      { lines: [line("area:texts", 15), line("group:dana", 0)] },
    ],
    ["a count", { lines: [line("area:texts", 5), line("group:dana", 0)] }],
    [
      "one person alone",
      { lines: [line("area:texts", 0), line("group:mira", 100)] },
    ],
  ] as [string, Partial<GateAccessRules>][])(
    "invariant: changes nothing in the answer, at any limit and for any words (%s)",
    async (_, rules) => {
      const open = [LUNCH, HOUSE]
      const answers = async () => {
        const found: unknown[] = []
        for (const about of SEARCHES)
          for (const limit of [1, 2, 3])
            found.push([
              about,
              limit,
              await asked(rules, {
                limit,
                ...(about === undefined ? {} : { about }),
              }),
            ])
        return found
      }
      await hold(open)
      const without = await answers()
      await hold([...CLOSED, ...open])
      expect(await answers()).toEqual(without)
    }
  )

  it("invariant: opens a person's own conversation with their line, and no group they are in", async () => {
    await hold([...CLOSED, LUNCH, HOUSE])
    const alone = await asked({
      lines: [line("area:texts", 0), line("group:mira", 100)],
    })
    expect(itemsOf(alone).map(({ who }) => who)).toEqual([
      "Mira Holt",
      "Mira Holt",
    ])
    const both = await asked({
      lines: [
        line("area:texts", 0),
        line("group:mira", 100),
        line("group:dana", 100),
      ],
    })
    expect(JSON.stringify(both)).not.toContain("for all")
    expect(itemsOf(both)).toHaveLength(5)
  })

  it("invariant: closes a group for someone who only reads along", async () => {
    const [, , group = LUNCH] = CLOSED
    await hold([group])
    const texts = async (see: number) =>
      itemsOf(
        await asked({
          lines: [line("area:texts", 100), line("group:dana", see)],
        })
      ).length
    expect(await texts(100)).toBe(2)
    expect(await texts(0)).toBe(0)
  })
})

describe("what the owner hides", () => {
  it.each([1, 3])(
    "invariant: a hidden name or number is confirmed by no search (%i at a time)",
    async (limit) => {
      await hold([...CLOSED, LUNCH, HOUSE])
      const find = (hide: AccessHide[], about: string) =>
        asked({ lines: [line("area:texts", 100, hide)] }, { about, limit })
      // Nobody of that name is anywhere, so whatever is said of it is what a wrong guess gets.
      const nobody = await find(["people"], "zyzzyva")
      expect(itemsOf(nobody)).toEqual([])
      for (const name of ["mira", "dana", "peck", "kit marsh"])
        expect(await find(["people"], name), name).toEqual(nobody)
      const lunch = await find(["people"], "lunch zyzzyva")
      expect(itemsOf(lunch).length).toBeGreaterThan(0)
      for (const name of ["mira", "dana", "holt"])
        expect(await find(["people"], `lunch ${name}`), name).toEqual(lunch)
      expect(itemsOf(await find(["contact"], "tobin"))).toHaveLength(1)
      expect(itemsOf(await find(["contact"], "example"))).toEqual([])
      expect(itemsOf(await find(["contact"], "5555550142"))).toEqual([])
    }
  )

  it("finds texts by who they are with, by the name the contacts give", async () => {
    await hold([...CLOSED, LUNCH, HOUSE])
    const rules = { lines: [line("area:texts", 100)] }
    const holt = itemsOf(await asked(rules, { about: "holt ladder" }))
    // The one that holds both words first, then the newest.
    expect(holt[0]?.["text"]).toBe("Owner: the ladder is back")
    expect(holt).toHaveLength(5)
    expect(itemsOf(await asked(rules, { about: "vane" }))).toMatchObject([
      { who: "Tobin Vane", text: "Tobin Vane: lunch was good" },
    ])
  })
})

describe("what needs the owner", () => {
  it("is the owed mail summed up, with a stand-in for a hidden sender and no trace of a closed one", async () => {
    const roof = owedThread("roof", "Cleo Varn", 8)
    const boat = owedThread("boat", "Dov Pellam", 9)
    const without = await needsOwner([roof])
    expect(without).toEqual([
      expect.objectContaining({
        who: "[Person KQR13]",
        about: "The roof",
        text: "A short account of it.",
      }),
    ])
    const withClosed = await needsOwner([roof, boat])
    expect(withClosed).toEqual(without)
    expect(JSON.stringify(withClosed)).not.toMatch(
      /cleo|varn|dov|pellam|boat/iu
    )
  })
})
