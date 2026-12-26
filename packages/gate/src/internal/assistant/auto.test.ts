import {
  KIND_ACCESS,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type { ConnectorManifest } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { verifyChain } from "../audit"
import { createExecutor } from "../executor"
import type { GateRequest, Reply } from "../http"
import { editIntent, intentStatus, propose } from "../intents"
import { tapApproval } from "../approvals"
import { accessState } from "../access/layers"
import type { ProposeInput } from "../intents"
import {
  auditRows,
  CALENDAR_OPS,
  MAIL_OPS,
  manifest,
  sample,
  setup,
  shownNow,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import {
  fakeItem,
  fakeThings,
  ITEM_ID,
} from "../things/fake-things.test-support"
import { createThingsTransport, THINGS_WRITERS } from "../things/things-writers"
import { openRules } from "./rules.test-support"
import { ASSISTANT_TOOLS } from "./tools"
import type { AssistantContext, ToolResult } from "./tools"

// What runs without asking where the owner lets a connector's changes run (ADR 0023), and every
// case that still waits for them.

const START = Date.parse("2026-12-21T10:00:00.000Z")
const OTHER_ID = "Ab3dEf6HjKm9PqRs2TuVwB"

let current: Setup | undefined

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(START)
})

afterEach(() => {
  vi.useRealTimers()
  current?.cleanup()
  current = undefined
})

/** The shipped Things manifest, whose writes are all reversible. */
function shippedThings(): ConnectorManifest {
  const things = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS["things"])
  )
  if (!things.ok) throw new Error(things.errors.join("; "))
  return things.value
}

function todo(id: string, name: string) {
  return {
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
  }
}

const TODOS: Readonly<Record<string, string>> = {
  "/things/items/t1": "Buy stamps",
  "/things/items/flagged": "Therapy session",
}

function dataPlane(request: GateRequest): Promise<Reply> {
  if (request.path === "/things/projects")
    return Promise.resolve({ status: 200, body: { projects: [] } })
  if (request.path === "/things/areas")
    return Promise.resolve({ status: 200, body: { areas: [] } })
  const name = TODOS[request.path]
  const id = request.path.split("/").at(-1) ?? ""
  return Promise.resolve(
    name === undefined
      ? { status: 404, body: { code: "not_found", message: "not found" } }
      : { status: 200, body: todo(id, name) }
  )
}

/** A gate with Things on, whose owner lets changes run when nothing about one calls for them. */
function made(connector: ConnectorManifest = shippedThings()) {
  current = setup([connector])
  const s = current
  openRules(s.db, 2)
  const ran: string[] = []
  const context: AssistantContext = {
    db: s.db,
    policy: s.policy,
    dataPlane,
    party: "claude",
    access: () => accessState(s.db),
    execute: (id) => {
      ran.push(id)
      return Promise.resolve({ ok: true })
    },
    now: () => Date.now(),
  }
  return { s, context, ran }
}

async function call(
  name: string,
  args: Record<string, unknown>,
  context: AssistantContext
): Promise<ToolResult> {
  const tool = ASSISTANT_TOOLS.find((candidate) => candidate.name === name)
  if (tool === undefined) throw new Error(`no tool ${name}`)
  return tool.run(args, context)
}

async function answer(
  name: string,
  args: Record<string, unknown>,
  context: AssistantContext
): Promise<{ id: string; state: unknown; next: string }> {
  const result = await call(name, args, context)
  if (result.outcome !== "ok") throw new Error(result.outcome)
  return {
    id: String(result.value["proposalId"]),
    state: result.value["state"],
    next: String(result.value["next"]),
  }
}

function actionsFor(s: Setup, id: string): string[] {
  return auditRows(s.db)
    .filter((row) => row.target === id)
    .map((row) => row.action)
}

/** An ordinary waiting answer, with no reason given. */
const PLAIN_WAIT =
  "It waits for the owner to approve it in eido. Nothing has changed yet."

const add = (title: string) => ["propose_things_todo", { title }] as const

it("may run six kinds of change to to-dos for a connector, and an email under its checks", () => {
  const unasked = Object.entries(KIND_ACCESS).flatMap(([kind, access]) =>
    access.unasked["claude"] === undefined
      ? []
      : [[kind, access.unasked["claude"]]]
  )
  expect(Object.fromEntries(unasked)).toEqual({
    "email.send": "rules",
    "things.add_todo": "runs",
    "things.schedule_todo": "runs",
    "things.complete_todo": "runs",
    "things.update_todo": "runs",
    "things.cancel_todo": "runs",
    "things.add_project": "runs",
  })
})

describe("a change where changes may run", () => {
  it("runs at once, says so, and is audited as one that asked nobody", async () => {
    const { s, context, ran } = made()
    const done = await answer(
      "propose_things_schedule",
      { id: "t1", when: "today" },
      context
    )
    expect(ran).toEqual([done.id])
    expect(intentStatus(s.db, done.id)).toEqual({
      state: "approved",
      tier: "auto",
    })
    expect(done.next).toContain("without")
    expect(actionsFor(s, done.id)).toContain("intent.remote_auto")
    expect(verifyChain(s.db).ok).toBe(true)
  })

  it("waits while changes ask each time", async () => {
    const { s, context, ran } = made()
    openRules(s.db, 1)
    const waiting = await answer(
      "propose_things_schedule",
      { id: "t1", when: "today" },
      context
    )
    expect(waiting).toMatchObject({ state: "pending", next: PLAIN_WAIT })
    expect(ran).toEqual([])
    expect(actionsFor(s, waiting.id)).not.toContain("intent.remote_auto")
  })

  it("is refused, and nothing is kept, where changes are closed", async () => {
    const { s, context, ran } = made()
    openRules(s.db, 0)
    const refused = await call(
      "propose_things_schedule",
      { id: "t1", when: "today" },
      context
    )
    expect(refused.outcome).toBe("refused")
    expect(ran).toEqual([])
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM intents").get()).toEqual({
      n: 0,
    })
  })

  it("is executed by the executor, with no passkey", async () => {
    const { s, context } = made()
    const executor = createExecutor(
      s.db,
      THINGS_WRITERS,
      createThingsTransport(() => Promise.resolve("Hf7rPQ6kxxKx5Y2gqaUJr7"))
    )
    const done = await answer(
      "propose_things_complete",
      { id: "t1" },
      { ...context, execute: (id) => executor.execute(id) }
    )
    expect(done.state).toBe("executed")
    expect(done.next).toBe("Done without asking, as the owner's rules allow.")
  })

  it("invariant: is answered the same whether or not another to-do has the same title", async () => {
    const answers = []
    for (const other of ["Buy stamps", "Buy bread"]) {
      const { s, context } = made()
      const things = fakeThings({
        [ITEM_ID]: fakeItem({ name: "Buy stamps" }),
        [OTHER_ID]: fakeItem({ name: other }),
      })
      const executor = createExecutor(
        s.db,
        THINGS_WRITERS,
        createThingsTransport(things.run)
      )
      const { id, ...said } = await answer(
        "propose_things_complete",
        { id: ITEM_ID },
        {
          ...context,
          dataPlane: (request) =>
            request.path === `/things/items/${ITEM_ID}`
              ? Promise.resolve({
                  status: 200,
                  body: todo(ITEM_ID, "Buy stamps"),
                })
              : dataPlane(request),
          execute: (id) => executor.execute(id),
        }
      )
      // Whether it can be undone does differ, and only the owner's screens say so.
      answers.push({ said, undone: (await executor.undo(id)).ok })
      s.cleanup()
      current = undefined
    }
    expect(answers.map(({ undone }) => undone)).toEqual([false, true])
    expect(answers[0]?.said).toEqual(answers[1]?.said)
  })

  it.each([
    ["propose_things_cancel", { id: "t1" }],
    ["propose_things_project", { title: "Fix the fence" }],
    ["propose_things_update", { id: "t1", when: "today" }],
    ["propose_things_update", { id: "t1", deadline: "2026-12-31" }],
    ["propose_things_todo", { title: "Book flights" }],
  ])("runs %s with %o", async (name, args) => {
    const { context, ran } = made()
    const done = await answer(name, args, context)
    expect(ran).toEqual([done.id])
  })
})

describe("text in a change that may run", () => {
  it.each([
    ["the title", { title: "New name" }],
    ["the notes", { notes: "New notes" }],
    ["every tag", { tags: [] }],
  ])("runs an update that replaces %s", async (_, change) => {
    const { s, context, ran } = made()
    const done = await answer(
      "propose_things_update",
      { id: "t1", ...change },
      context
    )
    expect(ran).toEqual([done.id])
    expect(actionsFor(s, done.id)).toContain("intent.remote_auto")
  })

  const wordy = [
    ["a title", "propose_things_todo", { title: "Therapy session" }],
    [
      "a word broken up by an invisible character",
      "propose_things_todo",
      { title: "Ther\u200Bapy session" },
    ],
    ["a tag", "propose_things_todo", { title: "Call", tags: ["therapy"] }],
    [
      "a checklist item",
      "propose_things_todo",
      { title: "Pack", checklist: ["therapy notes"] },
    ],
    [
      "project notes",
      "propose_things_project",
      { title: "Health", notes: "therapy" },
    ],
    [
      "an update's notes",
      "propose_things_update",
      { id: "t1", notes: "therapy" },
    ],
  ] as const

  // It is the owner's own list, nobody else sees it, and the change can be undone.
  it.each(wordy)("runs with a private word in %s", async (_, name, args) => {
    const { context, ran } = made()
    const done = await answer(name, args, context)
    expect(ran).toEqual([done.id])
  })

  it("holds an update to one to-do whose own line asks, while others run", async () => {
    const { s, context, ran } = made()
    signedAccess(s.db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 2 },
        { party: "claude", thing: "item:todos:t1", act: 1 },
      ],
    })
    const waiting = await answer(
      "propose_things_update",
      { id: "t1", title: "New name" },
      context
    )
    expect(waiting.state).toBe("pending")
    expect(ran).toEqual([])
    const done = await answer(...add("Buy stamps"), context)
    expect(ran).toEqual([done.id])
  })

  it("does not change or reveal a to-do whose own title is flagged", async () => {
    const { context, ran } = made()
    const refused = await call(
      "propose_things_update",
      { id: "flagged", title: "New name" },
      context
    )
    expect(refused.outcome).toBe("refused")
    expect(ran).toEqual([])
  })
})

describe("what still waits where changes may run", () => {
  const remote = (
    s: Setup,
    kind: Parameters<typeof sample>[0],
    extra: Partial<ProposeInput> = {}
  ) => {
    const result = propose(s.db, s.policy, {
      intent: sample(kind),
      origin: "reactive",
      party: "claude",
      ...extra,
    })
    if (!result.ok) throw new Error(result.code)
    return result
  }

  // An Apple write, a send, deletes, and two kinds eido itself may run: none of them ever runs
  // for a connector, whatever the rules say.
  it.each([
    "apple.reminder_create",
    "email.send",
    "email.trash",
    "calendar.delete",
    "email.archive",
    "calendar.create",
  ] as const)("%s, which never runs for a connector", (kind) => {
    const apple = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS["apple-eventkit"])
    )
    if (!apple.ok) throw new Error(apple.errors.join("; "))
    current = setup([
      manifest("mail", MAIL_OPS),
      manifest("calendar", CALENDAR_OPS),
      apple.value,
    ])
    openRules(current.db, 2)
    expect(remote(current, kind).tier).toBe("approval")
  })

  it("an irreversible operation", async () => {
    // This fixture marks the schedule operation irreversible.
    const { context, ran } = made(manifest("things", THINGS_OPS))
    const waiting = await answer(
      "propose_things_schedule",
      { id: "t1", when: "today" },
      context
    )
    expect(waiting.state).toBe("pending")
    expect(ran).toEqual([])
  })

  it("nothing in a to-do core marked as private, which runs", () => {
    const { s } = made()
    const marked = remote(s, "things.schedule_todo", {
      sensitivity: "sensitive",
    })
    expect(marked.tier).toBe("auto")
  })

  it("a proactive proposal", () => {
    const { s } = made()
    expect(
      remote(s, "things.schedule_todo", { origin: "proactive" }).tier
    ).toBe("approval")
  })

  it("a proposal from injection-flagged material", () => {
    const { s } = made()
    expect(
      remote(s, "things.schedule_todo", {
        injection: { reasons: ["hidden-characters"] },
      }).tier
    ).toBe("approval")
  })
})

it("runs every change of a long run, with no limit on how many", async () => {
  const { s, context, ran } = made()
  // Across tools: 60 new to-dos and 60 reschedules, all within a minute.
  for (let n = 0; n < 60; n += 1) {
    expect((await answer(...add(`To-do ${String(n)}`), context)).state).toBe(
      "approved"
    )
    await answer(
      "propose_things_schedule",
      { id: "t1", when: n % 2 === 0 ? "today" : "tomorrow" },
      context
    )
  }
  expect(ran).toHaveLength(120)
  expect(
    auditRows(s.db).some((row) => row.action === "intent.tier_escalated")
  ).toBe(false)
})

it("keeps a change that waited waiting once the owner edits it, where the rules would now let it run", async () => {
  const { s, context } = made()
  openRules(s.db, 1)
  const held = await answer(...add("Held"), context)
  openRules(s.db, 2)
  const edited = editIntent(
    s.db,
    context.policy,
    held.id,
    { kind: "things.add_todo", args: { title: "Held, reworded" } },
    "approver"
  )
  expect(edited).toMatchObject({ ok: true, tier: "approval" })
  if (!edited.ok) throw new Error(edited.code)
  expect(
    tapApproval(s.db, edited.intentId, shownNow(s.db, edited.intentId))
  ).toMatchObject({
    ok: true,
  })
})

describe("a change to a to-do that is not there to change", () => {
  it.each([
    ["propose_things_schedule", { when: "today" }],
    ["propose_things_complete", {}],
    ["propose_things_cancel", {}],
  ])(
    "%s answers an unknown, project or flagged id as an update does, proposing nothing",
    async (name, rest) => {
      const { s, context } = made()
      const update = await call(
        "propose_things_update",
        { id: "nothing", when: "today" },
        context
      )
      expect(update.outcome).toBe("refused")
      // A project id is not found by the to-do read, like an unknown one.
      for (const id of ["nothing", "a-project", "flagged"])
        expect(await call(name, { id, ...rest }, context)).toEqual(update)
      expect(
        s.db.prepare("SELECT COUNT(*) AS n FROM intents").get()?.["n"]
      ).toBe(0)
    }
  )
})
