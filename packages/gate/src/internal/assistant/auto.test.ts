import {
  KIND_ACCESS,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type { ConnectorManifest } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { append, verifyChain } from "../audit"
import { payloadHash } from "../canonical"
import { createExecutor } from "../executor"
import type { GateRequest, Reply } from "../http"
import { editIntent, intentStatus, propose } from "../intents"
import { tapApproval } from "../approvals"
import { accessLayers } from "../access/layers"
import type { ProposeInput } from "../intents"
import {
  auditRows,
  CALENDAR_OPS,
  MAIL_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createThingsTransport, THINGS_WRITERS } from "../things/things-writers"
import { openRules } from "./rules.test-support"
import { ASSISTANT_TOOLS } from "./tools"
import type { AssistantContext, ToolResult } from "./tools"

// What runs without asking where the owner lets a connector's changes run (ADR 0023), and every
// case that still waits for them.

const START = Date.parse("2026-12-21T10:00:00.000Z")
const MINUTE = 60_000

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
    layers: () => accessLayers(s.db),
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

  it("is executed by the executor, with no passkey and no undo", async () => {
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
    expect(done.next).toBe(
      "Done without asking, as the owner's rules allow; eido cannot undo it."
    )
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

  const flagged = [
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

  it.each(flagged)("waits with flagged text in %s", async (_, name, args) => {
    const { context, ran } = made()
    const waiting = await answer(name, args, context)
    expect(waiting).toMatchObject({ state: "pending", next: PLAIN_WAIT })
    expect(ran).toEqual([])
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

  it("a proposal core marked sensitive", () => {
    const { s } = made()
    const byGate = remote(s, "things.schedule_todo", {
      sensitivity: "sensitive",
    })
    expect(byGate.tier).toBe("approval")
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

describe("the hourly cap on runs without asking", () => {
  async function runTwenty(context: AssistantContext) {
    // Across tools: 10 new to-dos and 10 reschedules, a minute apart.
    for (let n = 0; n < 10; n += 1) {
      await answer(...add(`To-do ${String(n)}`), context)
      await answer(
        "propose_things_schedule",
        { id: "t1", when: `2027-01-${String(n + 10)}` },
        context
      )
      vi.setSystemTime(Date.now() + MINUTE)
    }
  }

  it("holds the 21st across tools, says why, and resumes once the hour passes", async () => {
    const { s, context, ran } = made()
    await runTwenty(context)
    expect(ran).toHaveLength(20)
    const held = await answer(...add("One more"), context)
    expect(held.state).toBe("pending")
    expect(held.next).toBe(
      `20 changes already ran without asking in the last hour, so this one was held. ${PLAIN_WAIT}`
    )
    expect(ran).toHaveLength(20)
    expect(actionsFor(s, held.id)).toContain("intent.tier_escalated")
    expect(actionsFor(s, held.id)).not.toContain("intent.remote_auto")
    // The first two runs were at START; they leave the window an hour later.
    vi.setSystemTime(START + 60 * MINUTE - 1)
    expect((await answer(...add("Still held"), context)).state).toBe("pending")
    vi.setSystemTime(START + 60 * MINUTE)
    await answer(...add("Runs again"), context)
    expect(ran).toHaveLength(21)
  })

  it("is counted from the audit rows on disk, not from this process's memory", async () => {
    const { s, context, ran } = made()
    for (let n = 0; n < 20; n += 1)
      append(s.db, {
        actor: "policy",
        action: "intent.remote_auto",
        target: `earlier-${String(n)}`,
        detailHash: payloadHash({ n }),
      })
    expect((await answer(...add("After a restart"), context)).state).toBe(
      "pending"
    )
    expect(ran).toEqual([])
  })

  it("does not count what eido ran for itself", async () => {
    const { s, context, ran } = made()
    for (let n = 0; n < 25; n += 1)
      expect(
        propose(s.db, s.policy, {
          intent: sample("things.add_todo", { title: `Own ${String(n)}` }),
          origin: "reactive",
        })
      ).toMatchObject({ ok: true, tier: "auto" })
    await answer(...add("First from the connector"), context)
    expect(ran).toHaveLength(1)
  })

  it("holds a text edit too, with the same answer, and gives flagged text its own", async () => {
    const { context } = made()
    await runTwenty(context)
    const ordinary = await answer(...add("Buy milk"), context)
    expect(ordinary.next).toContain("20 changes already ran")
    const edit = await answer(
      "propose_things_update",
      { id: "t1", title: "New name" },
      context
    )
    expect(edit).toMatchObject({ state: "pending", next: ordinary.next })
    const flagged = await answer(...add("Therapy session"), context)
    expect(flagged.state).toBe("pending")
  })

  it("leaves a held to-do editable and still needing approval", async () => {
    const { s, context } = made()
    await runTwenty(context)
    const held = await answer(...add("Held"), context)
    // The rules would let this kind run; the edit must not make it run, or refuse it.
    const edited = editIntent(
      s.db,
      context.policy,
      held.id,
      { kind: "things.add_todo", args: { title: "Held, reworded" } },
      "approver"
    )
    expect(edited).toMatchObject({ ok: true, tier: "approval" })
    if (!edited.ok) throw new Error(edited.code)
    expect(tapApproval(s.db, edited.intentId, new Date())).toMatchObject({
      ok: true,
    })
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
