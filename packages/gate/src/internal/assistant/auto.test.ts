import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import type { ConnectorManifest } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { append, verifyChain } from "../audit"
import { payloadHash } from "../canonical"
import { prepareControlApproval } from "../control-approvals"
import { createExecutor } from "../executor"
import type { GateRequest, Reply } from "../http"
import { decidePending, editIntent, intentStatus, propose } from "../intents"
import type { ProposeInput } from "../intents"
import { loadPolicy, preparePolicyChange, setPolicyOverrides } from "../policy"
import {
  auditRows,
  CALENDAR_OPS,
  controlAuthorization,
  MAIL_OPS,
  manifest,
  sample,
  setup,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createThingsTransport, THINGS_WRITERS } from "../things/things-writers"
import {
  approvedAssistantAccess,
  ASSISTANT_ACCESS_TARGET,
  AssistantAccessInvalid,
  assistantAccessView,
  grantedTools,
  prepareAssistantAccess,
  setAssistantAccess,
} from "./access"
import { advertisedDescription, ASSISTANT_TOOLS } from "./tools"
import type { AssistantContext, ToolResult } from "./tools"

// The `auto` approval mode, "Run without asking" (ADR 0019): which tools may take it, what it
// runs, and every case that still waits for the owner's passkey.

const START = Date.parse("2026-12-21T10:00:00.000Z")
const MINUTE = 60_000

const THINGS_TOOLS = [
  "propose_things_todo",
  "propose_things_schedule",
  "propose_things_complete",
  "propose_things_update",
  "propose_things_cancel",
  "propose_things_project",
]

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

/** A gate with Things on, and a context whose tool the owner signed `auto`. */
function made(connector: ConnectorManifest = shippedThings()) {
  current = setup([connector])
  const s = current
  const ran: string[] = []
  const context: AssistantContext = {
    db: s.db,
    policy: s.policy,
    dataPlane,
    approval: "auto",
    execute: (id) => {
      ran.push(id)
      return Promise.resolve({ ok: true })
    },
    now: () => Date.now(),
  }
  return { s, context, ran }
}

/** The context after the owner signs these permission tiers. */
function withTiers(
  s: Setup,
  context: AssistantContext,
  tiers: Record<string, string>
): AssistantContext {
  const override = { version: 1, tiers }
  setPolicyOverrides(
    s.db,
    override,
    "owner",
    controlAuthorization(s.db, preparePolicyChange(s.db, override))
  )
  return { ...context, policy: loadPolicy(s.db, s.options).policy }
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
  "It waits for the owner to approve it with their passkey in eido. Nothing has changed yet."

const add = (title: string) => ["propose_things_todo", { title }] as const

describe("who may take auto mode", () => {
  const refused = [
    ["a read tool", "things_list"],
    ["an Apple reminder", "propose_reminder"],
    ["a calendar event", "propose_calendar_event"],
  ] as const

  it.each(refused)("is refused on %s when preparing", (_, name) => {
    const { s } = made()
    expect(() =>
      prepareAssistantAccess(s.db, {
        tools: [{ name, enabled: true, approval: "auto" }],
      })
    ).toThrow(AssistantAccessInvalid)
  })

  it.each(refused)(
    "is refused on %s when storing, even under a signature over that table",
    (_, name) => {
      const { s } = made()
      const table = {
        tools: [{ name, enabled: true, approval: "auto" as const }],
      }
      const authorization = controlAuthorization(
        s.db,
        prepareControlApproval(
          s.db,
          "policy.set",
          ASSISTANT_ACCESS_TARGET,
          table
        )
      )
      expect(() => setAssistantAccess(s.db, table, authorization)).toThrow(
        AssistantAccessInvalid
      )
      expect(approvedAssistantAccess(s.db)).toEqual({ tools: [] })
    }
  )

  it("is allowed on the six Things tools only, and the signed mode reaches the grant", () => {
    const { s } = made()
    const view = assistantAccessView(s.db, ["proposals"])
    expect(
      view.tools.filter((tool) => tool.autoAllowed).map((tool) => tool.name)
    ).toEqual(THINGS_TOOLS)
    // Nothing is auto until the owner signs it.
    for (const grant of grantedTools(s.db, ["proposals"]))
      expect(grant.approval).toBe("each")
    const table = {
      tools: THINGS_TOOLS.map((name) => ({
        name,
        enabled: true,
        approval: "auto" as const,
      })),
    }
    const prepared = prepareAssistantAccess(s.db, table)
    setAssistantAccess(s.db, table, controlAuthorization(s.db, prepared))
    expect(
      grantedTools(s.db, ["proposals"])
        .filter((grant) => grant.approval === "auto")
        .map((grant) => grant.tool.name)
    ).toEqual(THINGS_TOOLS)
  })

  it("states the granted mode in the description a client sees", () => {
    const tool = ASSISTANT_TOOLS.find(
      (candidate) => candidate.name === "propose_things_schedule"
    )
    if (tool === undefined) throw new Error("no tool")
    expect(advertisedDescription(tool, "auto")).toContain("run without asking")
    expect(advertisedDescription(tool, "each")).not.toContain("without asking")
    expect(advertisedDescription(tool, "policy")).not.toContain(
      "without asking"
    )
  })
})

describe("a proposal under auto mode", () => {
  it("runs at once, says so, and is audited apart from a policy run", async () => {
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
    expect(actionsFor(s, done.id)).not.toContain("intent.remote_policy_tier")
    expect(verifyChain(s.db).ok).toBe(true)
  })

  it.each(["each", "policy"] as const)(
    "waits under %s approval",
    async (approval) => {
      const { s, context, ran } = made()
      const waiting = await answer(
        "propose_things_schedule",
        { id: "t1", when: "today" },
        { ...context, approval }
      )
      expect(waiting.state).toBe("pending")
      expect(ran).toEqual([])
      expect(actionsFor(s, waiting.id)).not.toContain("intent.remote_auto")
    }
  )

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
      "Done without asking, as the owner set for this tool; eido cannot undo it."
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

describe("text under auto mode", () => {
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

  it.each(flagged)("runs flagged text in %s", async (_, name, args) => {
    const { context, ran } = made()
    const done = await answer(name, args, context)
    expect(ran).toEqual([done.id])
  })

  it("still holds a flagged new to-do under policy, where an ordinary one runs", async () => {
    const { context, ran } = made()
    const policyMode = { ...context, approval: "policy" as const }
    const waiting = await answer(...add("Therapy session"), policyMode)
    expect(waiting).toMatchObject({ state: "pending", next: PLAIN_WAIT })
    const done = await answer(...add("Buy stamps"), policyMode)
    expect(ran).toEqual([done.id])
  })

  it("holds an update when the owner's signed permissions set it to approval", async () => {
    const { s, context, ran } = made()
    const signed = withTiers(s, context, { "things.update_todo": "approval" })
    const waiting = await answer(
      "propose_things_update",
      { id: "t1", title: "New name" },
      signed
    )
    expect(waiting.state).toBe("pending")
    expect(waiting.next).toContain("permissions keep this kind")
    expect(ran).toEqual([])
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

describe("what still waits for the passkey under auto mode", () => {
  const remote = (
    s: Setup,
    kind: Parameters<typeof sample>[0],
    extra: Partial<ProposeInput> = {}
  ) => {
    const result = propose(s.db, s.policy, {
      intent: sample(kind),
      origin: "reactive",
      remote: true,
      remoteApproval: "auto",
      ...extra,
    })
    if (!result.ok) throw new Error(result.code)
    return result
  }

  // The floors (an Apple write, a send, deletes) and two kinds whose own tier is auto: none is
  // on the mode's list, so `auto` reads as `each` for them even where the gate is asked directly.
  it.each([
    "apple.reminder_create",
    "email.send",
    "email.trash",
    "calendar.delete",
    "email.archive",
    "calendar.create",
  ] as const)("%s, which the mode does not cover", (kind) => {
    const apple = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS["apple-eventkit"])
    )
    if (!apple.ok) throw new Error(apple.errors.join("; "))
    current = setup([
      manifest("mail", MAIL_OPS),
      manifest("calendar", CALENDAR_OPS),
      apple.value,
    ])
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

  it("a proposal core marked sensitive, without saying so", () => {
    const { s } = made()
    const byGate = remote(s, "things.schedule_todo", {
      sensitivity: "sensitive",
    })
    expect(byGate.tier).toBe("approval")
    expect(byGate.autoHeld).toBeUndefined()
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

  it.each(["things.schedule_todo", "things.add_todo"])(
    "%s when the owner's signed permissions set it to approval",
    async (kind) => {
      const { s, context, ran } = made()
      const signed = withTiers(s, context, { [kind]: "approval" })
      const waiting = await answer(
        kind === "things.add_todo"
          ? "propose_things_todo"
          : "propose_things_schedule",
        kind === "things.add_todo"
          ? { title: "Book flights" }
          : { id: "t1", when: "today" },
        signed
      )
      expect(waiting.state).toBe("pending")
      expect(waiting.next).toContain("permissions keep this kind")
      expect(ran).toEqual([])
    }
  )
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

  it("counts auto mode runs only", async () => {
    const { context, ran } = made()
    // add_todo is shipped auto, so these run under `policy`.
    for (let n = 0; n < 20; n += 1)
      await answer(...add(`Policy ${String(n)}`), {
        ...context,
        approval: "policy",
      })
    await answer(...add("First auto"), context)
    expect(ran).toHaveLength(21)
  })

  it("holds text edits and flagged text too, with the same answer", async () => {
    const { context } = made()
    await runTwenty(context)
    const ordinary = await answer(...add("Buy milk"), context)
    expect(ordinary.next).toContain("20 changes already ran")
    const flagged = await answer(...add("Therapy session"), context)
    const edit = await answer(
      "propose_things_update",
      { id: "t1", title: "New name" },
      context
    )
    for (const held of [flagged, edit]) {
      expect(held.state).toBe("pending")
      expect(held.next).toBe(ordinary.next)
    }
  })

  it("leaves a held to-do editable and still needing approval", async () => {
    const { s, context } = made()
    await runTwenty(context)
    const held = await answer(...add("Held"), context)
    // The kind's own tier is auto; the edit must not move the proposal to it, or refuse it.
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
      decidePending(s.db, edited.intentId, "approved", "approver")
    ).toBeDefined()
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
