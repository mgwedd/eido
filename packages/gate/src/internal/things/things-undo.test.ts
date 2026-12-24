import { readFileSync } from "node:fs"
import { join } from "node:path"
import { validateGateAuditPage } from "@eido/schemas"
import type { ConnectorManifest, Intent } from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import { verifyChain } from "../audit"
import { createExecutor } from "../executor"
import { editIntent, propose } from "../intents"
import { auditPage } from "../phone/pages"
import {
  THINGS_OPS,
  auditRows,
  loggedText,
  manifest,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import {
  SessionBridgeOutcomeUnknownError,
  SessionUnavailableError,
} from "../session-bridge/client"
import { SCRIPTS_DIR } from "./runner"
import type { ThingsScriptRunner } from "./runner"
import {
  AREA_ID,
  ITEM_ID,
  PROJECT_ID,
  TODAY,
  fakeItem,
  fakeThings,
  withoutReads,
} from "./fake-things.test-support"
import type { FakeItem } from "./fake-things.test-support"
import { parseItemState, placementOf } from "./things-undo"
import { THINGS_WRITERS, createThingsTransport } from "./things-writers"

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
  vi.restoreAllMocks()
})

function thingsManifest(): ConnectorManifest {
  return {
    ...manifest("things", THINGS_OPS),
    auth: { type: "macos-automation", scopes: ["write"] },
    egress: { hosts: [] },
  }
}

/** A stored intent ready to run, by passkey (`approval`) or by the owner's permissions (`auto`). */
function ready(
  intent: Intent,
  runner: ThingsScriptRunner,
  tier: "approval" | "auto" = "approval"
) {
  s ??= setup([thingsManifest()])
  const { db, policy } = s
  // Only a connector's to-do changes may run unasked, so the "auto" ones are the connector's.
  if (tier === "auto") signedAccess(db, { dial: 3 })
  const proposed = propose(db, policy, {
    intent,
    origin: "reactive",
    ...(tier === "auto" ? { party: "claude" } : {}),
  })
  if (!proposed.ok) throw new Error(proposed.code)
  const id = proposed.intentId
  db.prepare("UPDATE intents SET tier=? WHERE id=?").run(tier, id)
  if (tier === "approval") {
    db.exec(
      "INSERT OR IGNORE INTO credentials(credential_id,public_key,sign_count,created_at) VALUES ('credential','synthetic-public-key',0,'now')"
    )
    db.prepare(
      "INSERT INTO approval_nonces(nonce,intent_id,issued_at,used_at) VALUES (?,?,'then','now')"
    ).run(`nonce-${id}`, id)
    db.prepare(
      "INSERT INTO approvals(intent_id,bundle_hash,decision,signature,credential_id,sign_count,nonce,decided_at) SELECT id,payload_hash,'approved','synthetic-signature','credential',0,?,'now' FROM intents WHERE id=?"
    ).run(`nonce-${id}`, id)
    db.prepare("UPDATE intents SET state='approved' WHERE id=?").run(id)
  } else db.prepare("UPDATE intents SET state='proposed' WHERE id=?").run(id)
  const executor = createExecutor(
    db,
    THINGS_WRITERS,
    createThingsTransport(runner)
  )
  return {
    id,
    db,
    executor,
    inverse: (): unknown => {
      const stored = db
        .prepare("SELECT inverse_op FROM executions WHERE intent_id=?")
        .get(id)?.["inverse_op"]
      return typeof stored === "string" ? JSON.parse(stored) : null
    },
    actions: () =>
      auditRows(db)
        .filter((row) => row.target === id)
        .map((row) => row.action),
  }
}

/** The Activity projection of the execution row of `id`. */
function offered(id: string) {
  if (s === undefined) throw new Error("no setup")
  const reply = auditPage(
    { db: s.db } as Parameters<typeof auditPage>[0],
    { query: new URLSearchParams({ limit: "50" }) } as Parameters<
      typeof auditPage
    >[1]
  )
  const page = validateGateAuditPage(reply.body)
  if (!page.ok) throw new Error(JSON.stringify(reply).slice(0, 300))
  return page.value.entries.find(
    (entry) => entry.target === id && entry.action === "execute"
  )?.undo
}

/** What the person sees of an item: everything but the clock-like modification counter. */
const seen = (item: FakeItem) => ({ ...item, modified: 0 })

const CHANGES: {
  name: string
  before: Partial<FakeItem>
  intent: Intent
}[] = [
  {
    name: "complete",
    before: { inbox: true },
    intent: { kind: "things.complete_todo", args: { id: ITEM_ID } },
  },
  {
    name: "cancel",
    before: { inbox: true },
    intent: { kind: "things.cancel_todo", args: { id: ITEM_ID } },
  },
  {
    name: "schedule from Anytime",
    before: { areaId: AREA_ID },
    intent: {
      kind: "things.schedule_todo",
      args: { id: ITEM_ID, when: "2027-01-15" },
    },
  },
  {
    name: "schedule from Someday",
    before: { someday: true },
    intent: {
      kind: "things.schedule_todo",
      args: { id: ITEM_ID, when: "today" },
    },
  },
  {
    name: "schedule from a date",
    before: { activation: "2027-02-01" },
    intent: {
      kind: "things.schedule_todo",
      args: { id: ITEM_ID, when: "someday" },
    },
  },
  {
    name: "update of every text field and the deadline, one of them empty before",
    before: { notes: "", tags: "Home", due: "2027-03-01", inbox: true },
    intent: {
      kind: "things.update_todo",
      args: {
        id: ITEM_ID,
        title: "New title",
        notes: "New notes",
        tags: ["Work", "Urgent"],
        deadline: "clear",
      },
    },
  },
  {
    name: "update that moves an Inbox to-do into a project",
    before: { inbox: true },
    intent: {
      kind: "things.update_todo",
      args: { id: ITEM_ID, project: PROJECT_ID },
    },
  },
]

describe.each(["approval", "auto"] as const)("undo of a %s change", (tier) => {
  it.each(CHANGES)(
    "$name puts back exactly what was there",
    async ({ before, intent }) => {
      const things = fakeThings({ [ITEM_ID]: fakeItem(before) })
      const original = seen(things.item(ITEM_ID))
      const f = ready(intent, things.run, tier)
      expect(await f.executor.execute(f.id)).toMatchObject({ ok: true })
      expect(seen(things.item(ITEM_ID))).not.toEqual(original)
      expect(offered(f.id)).toBe("available")

      expect(await f.executor.undo(f.id)).toMatchObject({ ok: true })

      expect(seen(things.item(ITEM_ID))).toEqual(original)
      expect(offered(f.id)).not.toBe("available")
      const restore = things.calls.at(-1)
      expect([restore?.script, restore?.key]).toEqual([
        "restore-item",
        `${f.id}:undo`,
      ])
      expect(verifyChain(f.db).ok).toBe(true)
    }
  )
})

it("an added to-do and an added project are undone by cancelling them", async () => {
  const things = fakeThings()
  for (const [intent, id] of [
    [{ kind: "things.add_todo", args: { title: "New one" } }, ITEM_ID],
    [{ kind: "things.add_project", args: { title: "New plan" } }, PROJECT_ID],
  ] as const) {
    const f = ready(intent, things.run)
    await f.executor.execute(f.id)
    expect(offered(f.id)).toBe("available")
    expect(await f.executor.undo(f.id)).toMatchObject({ ok: true })
    expect(things.item(id).status).toBe("canceled")
  }
})

describe("only what the change altered is put back", () => {
  it("leaves a field the update named but did not change, and every field it did not name", async () => {
    const things = fakeThings({
      [ITEM_ID]: fakeItem({ name: "Same", notes: "Old", due: "2027-03-01" }),
    })
    const f = ready(
      {
        kind: "things.update_todo",
        args: { id: ITEM_ID, title: "Same", notes: "New" },
      },
      things.run
    )
    await f.executor.execute(f.id)
    expect(f.inverse()).toMatchObject({ notes: "Old" })
    expect(Object.keys(f.inverse() as object).sort()).toEqual([
      "expected",
      "for",
      "id",
      "notes",
      "op",
    ])
  })
})

describe("an item changed after eido's write", () => {
  it.each([
    ["its title", { name: "Edited by hand" }],
    ["its status", { status: "completed" }],
    ["nothing visible but its modification date", {}],
  ] as const)(
    "is not touched when the change is %s, and the refusal says so",
    async (_name, edit) => {
      const things = fakeThings({ [ITEM_ID]: fakeItem({ inbox: true }) })
      const f = ready(
        {
          kind: "things.update_todo",
          args: { id: ITEM_ID, notes: "From eido" },
        },
        things.run
      )
      await f.executor.execute(f.id)
      things.touch(ITEM_ID, edit)
      const edited = { ...things.item(ITEM_ID) }

      const refused = { ok: false, code: "item_changed" }
      expect(await f.executor.undo(f.id)).toEqual(refused)
      expect(things.item(ITEM_ID)).toEqual(edited)
      expect(f.actions()).toContain("undo.refused.item_changed")
      // Asking again answers the same, never that the Undo may have run.
      expect(await f.executor.undo(f.id)).toEqual(refused)
    }
  )

  it("is not reopened when an open to-do of the same name has appeared", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const f = ready(
      { kind: "things.complete_todo", args: { id: ITEM_ID } },
      things.run
    )
    await f.executor.execute(f.id)
    things.store.set("Zz9yXw8vUt7sRq6pOn5mLk", fakeItem())
    expect(await f.executor.undo(f.id)).toEqual({
      ok: false,
      code: "item_changed",
    })
    expect(things.item(ITEM_ID).status).toBe("completed")
  })
})

describe("a prior state that cannot be put back offers no undo", () => {
  const schedule: Intent = {
    kind: "things.schedule_todo",
    args: { id: ITEM_ID, when: "2027-01-15" },
  }
  const complete: Intent = {
    kind: "things.complete_todo",
    args: { id: ITEM_ID },
  }
  const cases: [string, Partial<FakeItem>, Intent][] = [
    [
      "a to-do in Today, which may be This Evening",
      { today: true, activation: TODAY },
      schedule,
    ],
    ["a completed to-do being rescheduled", { status: "completed" }, schedule],
    ["a to-do already completed", { status: "completed" }, complete],
    ["a to-do in the Trash", { trashed: true }, complete],
    [
      "a move to the Logbook",
      { inbox: true },
      {
        kind: "things.update_todo",
        args: { id: ITEM_ID, title: "x", list: "Logbook" },
      },
    ],
    [
      "a state too long to pass back to the restore script",
      { notes: "n".repeat(70_000), inbox: true },
      complete,
    ],
    [
      "prior notes longer than an undo can hold",
      { notes: "n".repeat(20_001) },
      { kind: "things.update_todo", args: { id: ITEM_ID, notes: "short" } },
    ],
  ]

  it.each(cases)("%s", async (_name, before, intent) => {
    const things = fakeThings({ [ITEM_ID]: fakeItem(before) })
    const f = ready(intent, things.run)
    expect(await f.executor.execute(f.id)).toMatchObject({ ok: true })
    expect(f.inverse()).toBeNull()
    expect(offered(f.id)).toBe("none")
    expect(await f.executor.undo(f.id)).toEqual({
      ok: false,
      code: "no_inverse",
    })
  })

  it("a completed repeating to-do, whose next copy Things has made", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const run: ThingsScriptRunner = async (script, argv, options) => {
      const out = await things.run(script, argv, options)
      if (script === "complete-todo")
        things.store.set("Zz9yXw8vUt7sRq6pOn5mLk", fakeItem())
      return out
    }
    const f = ready(complete, run)
    await f.executor.execute(f.id)
    expect(f.inverse()).toBeNull()
  })

  it("a write Things dropped without an error", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const f = ready(complete, (script, argv, options) =>
      script === "complete-todo"
        ? Promise.resolve(ITEM_ID)
        : things.run(script, argv, options)
    )
    await f.executor.execute(f.id)
    expect(f.inverse()).toBeNull()
  })
})

describe("a bridge that refuses the new read script", () => {
  it.each(CHANGES)(
    "runs $name as before, with no undo",
    async ({ before, intent }) => {
      const things = fakeThings({ [ITEM_ID]: fakeItem(before) })
      const f = ready(intent, withoutReads(things.run))
      expect(await f.executor.execute(f.id)).toMatchObject({ ok: true })
      expect(things.scripts()).toHaveLength(1)
      expect(f.inverse()).toBeNull()
      expect(offered(f.id)).toBe("none")
    }
  )

  it("still undoes an added to-do by cancelling it, as before", async () => {
    const things = fakeThings()
    const f = ready(
      { kind: "things.add_todo", args: { title: "New one" } },
      withoutReads(things.run),
      "auto"
    )
    await f.executor.execute(f.id)
    expect(f.inverse()).toEqual({
      kind: "things.cancel_todo",
      args: { id: ITEM_ID },
    })
  })
})

describe("the prior state is the one before the first attempt", () => {
  const intent: Intent = {
    kind: "things.update_todo",
    args: { id: ITEM_ID, notes: "From eido" },
  }

  it("after a crash in the write, a retry is not run and nothing is read again", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const f = ready(intent, async (script, argv, options) => {
      const out = await things.run(script, argv, options)
      if (script === "update-todo")
        throw new SessionBridgeOutcomeUnknownError("lost after it was sent")
      return out
    })
    expect(await f.executor.execute(f.id)).toEqual({
      ok: false,
      code: "outcome_unknown",
    })
    expect(await f.executor.execute(f.id)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    expect(things.scripts()).toEqual(["read-item-state", "update-todo"])
    expect(f.inverse()).toBeNull()
  })

  it("a repeat under the same key, answered from the journal, makes no inverse from eido's own write", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const journal = new Map<string, string>()
    const transport = createThingsTransport(async (script, argv, options) => {
      const done = journal.get(options?.idempotencyKey ?? "")
      if (done !== undefined) return done
      const out = await things.run(script, argv, options)
      if (options?.idempotencyKey !== undefined)
        journal.set(options.idempotencyKey, out)
      return out
    })
    const send = () =>
      transport({
        connector: "things",
        operation: "update_todo",
        url: "things:update_todo",
        method: "POST",
        body: JSON.stringify(intent),
        idempotencyKey: "same-key",
        intentKind: intent.kind,
      })
    expect((await send()).inverse).toMatchObject({ notes: "Old notes" })
    expect((await send()).inverse).toBeUndefined()
  })

  it("a write not sent keeps the approval, and the later run records the state before it", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    let down = true
    const f = ready(intent, (script, argv, options) =>
      down && script === "update-todo"
        ? Promise.reject(new SessionUnavailableError())
        : things.run(script, argv, options)
    )
    expect(await f.executor.execute(f.id)).toEqual({
      ok: false,
      code: "session_unavailable",
    })
    down = false
    await f.executor.execute(f.id)
    expect(f.inverse()).toMatchObject({ notes: "Old notes" })
  })
})

it("the prior title and notes are in the stored inverse and nowhere in logs or audit rows", async () => {
  const consoles = (["log", "info", "warn", "error", "debug"] as const).map(
    (level) => vi.spyOn(console, level).mockImplementation(() => undefined)
  )
  const things = fakeThings({
    [ITEM_ID]: fakeItem({ name: "SECRET-TITLE", notes: "SECRET-NOTES" }),
  })
  const f = ready(
    {
      kind: "things.update_todo",
      args: { id: ITEM_ID, title: "a", notes: "b" },
    },
    things.run
  )
  const executed = await f.executor.execute(f.id)
  things.touch(ITEM_ID, {})
  const refused = await f.executor.undo(f.id)
  expect(JSON.stringify(f.inverse())).toContain("SECRET-NOTES")
  const elsewhere = [
    JSON.stringify([executed, refused, auditRows(f.db)]),
    loggedText(f.db),
    JSON.stringify(consoles.flatMap((spy) => spy.mock.calls)),
  ].join()
  expect(elsewhere).not.toMatch(/SECRET/)
})

describe("the stored restore is bound to its change", () => {
  it.each([
    ["another item", { id: "Zz9yXw8vUt7sRq6pOn5mLk" }],
    ["another kind", { for: "things.cancel_todo" }],
  ])(
    "a restore naming %s is refused before any script",
    async (_name, edit) => {
      const things = fakeThings({ [ITEM_ID]: fakeItem() })
      const f = ready(
        { kind: "things.complete_todo", args: { id: ITEM_ID } },
        things.run
      )
      await f.executor.execute(f.id)
      f.db
        .prepare("UPDATE executions SET inverse_op=? WHERE intent_id=?")
        .run(JSON.stringify({ ...(f.inverse() as object), ...edit }), f.id)
      const ran = things.calls.length
      expect((await f.executor.undo(f.id)).ok).toBe(false)
      expect(things.calls).toHaveLength(ran)
    }
  )
})

describe("the two scripts", () => {
  const block = (name: string): string | undefined =>
    /-- state:begin[\s\S]*-- state:end/.exec(
      readFileSync(join(SCRIPTS_DIR, `${name}.applescript`), "utf8")
    )?.[0]

  it("build the state the same way, so an unchanged item compares equal", () => {
    expect(block("read-item-state")).toContain("on stateOf(itemId)")
    expect(block("restore-item")).toBe(block("read-item-state"))
  })
})

describe("parseItemState", () => {
  it.each([
    ["nothing", ""],
    ["an id alone, as a write prints", ITEM_ID],
  ])("reads %s as no state", (_name, output) => {
    expect(parseItemState(output)).toBeUndefined()
  })

  it("reads a note holding the field separator as no state", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem({ notes: "a\u001Fb" }) })
    expect(
      parseItemState(await things.run("read-item-state", [ITEM_ID]))
    ).toBeUndefined()
  })
})

it("no restore target is named for a day with a time, a past day or an unclear place", async () => {
  const things = fakeThings({ [ITEM_ID]: fakeItem({ inbox: true }) })
  const state = parseItemState(await things.run("read-item-state", [ITEM_ID]))
  if (state === undefined) throw new Error("no state")
  const at = (fields: object) =>
    placementOf({ ...state, inbox: false, ...fields })
  expect([
    at({ activation: "2027-01-01T09:30" }),
    at({ activation: "2026-01-01" }),
    at({}),
    at({ activation: "2027-01-01" }),
  ]).toEqual([undefined, undefined, undefined, "2027-01-01"])
})

describe("an edit of a waiting Things proposal", () => {
  it("cannot add a restore-only argument", () => {
    s = setup([thingsManifest()])
    const intent: Intent = {
      kind: "things.complete_todo",
      args: { id: ITEM_ID },
    }
    const proposed = propose(s.db, s.policy, { intent, origin: "reactive" })
    if (!proposed.ok) throw new Error(proposed.code)
    for (const edited of [
      { ...intent, args: { ...intent.args, status: "open" } },
      { op: "things.restore", for: intent.kind, id: ITEM_ID, expected: "x" },
    ])
      expect(
        editIntent(s.db, s.policy, proposed.intentId, edited, "approver")
      ).toMatchObject({ ok: false, code: "invalid_payload" })
  })
})
