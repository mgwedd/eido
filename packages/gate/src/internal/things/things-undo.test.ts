import { readFileSync } from "node:fs"
import { join } from "node:path"
import { validateGateApiError, validateGateAuditPage } from "@eido/schemas"
import type { ConnectorManifest, GateUndoResult, Intent } from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import { verifyChain } from "../audit"
import { createExecutor } from "../executor"
import { editIntent, propose } from "../intents"
import { auditPage } from "../phone/pages"
import { undo } from "../phone/undo"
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

/** What the phone is told of an Undo. */
const undone = (f: ReturnType<typeof ready>) =>
  undo(
    { db: f.db } as Parameters<typeof undo>[0],
    {
      body: () => Promise.resolve({ ok: true, text: "{}" }),
    } as unknown as Parameters<typeof undo>[1],
    f.id,
    (id) => f.executor.undo(id)
  )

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
    name: "schedule from Today",
    before: { today: true, activation: TODAY },
    intent: {
      kind: "things.schedule_todo",
      args: { id: ITEM_ID, when: "2027-01-15" },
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
      expect(restore?.script).toBe("restore-item")
      expect(restore?.key).toMatch(new RegExp(`^${f.id}:undo:[0-9a-f]{16}$`))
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
  const update: Intent = {
    kind: "things.update_todo",
    args: {
      id: ITEM_ID,
      title: "New title",
      notes: "New notes",
      tags: ["Work"],
      deadline: "2027-03-01",
      when: "2027-01-15",
      project: PROJECT_ID,
    },
  }
  const before = {
    tags: "Home",
    due: "2027-02-01",
    someday: true,
    areaId: AREA_ID,
  }
  /** Each part of the item, as the owner might change it later, and what the undo says of it. */
  const LATER: [string, Partial<FakeItem>, object][] = [
    ["its title", { name: "Mine" }, { field: "title", before: "Old title" }],
    ["its notes", { notes: "Mine" }, { field: "notes", before: "Old notes" }],
    ["its tags", { tags: "Mine" }, { field: "tags", before: "Home" }],
    [
      "its deadline",
      { due: "2028-01-01" },
      { field: "deadline", before: "2027-02-01" },
    ],
    ["its day", { activation: "2028-01-01" }, { field: "place" }],
    ["its project", { projectId: "" }, { field: "project" }],
    [
      "its place, by moving it to the Trash",
      { trashed: true },
      { field: "place" },
    ],
  ]

  it.each(LATER)(
    "invariant: %s stays as the owner made it, and all the rest is put back",
    async (_, edit, says) => {
      const things = fakeThings({ [ITEM_ID]: fakeItem(before) })
      const original = seen(things.item(ITEM_ID))
      const f = ready(update, things.run, "auto")
      await f.executor.execute(f.id)
      things.touch(ITEM_ID, edit)
      const reply = await undone(f)
      expect(reply.status).toBe(200)
      const { notPutBack } = reply.body as GateUndoResult
      expect(notPutBack).toEqual(expect.arrayContaining([says]))
      const now = seen(things.item(ITEM_ID))
      if (!("trashed" in edit)) {
        expect(notPutBack).toHaveLength(1)
        // A day moved by hand keeps the to-do out of Someday, where it was.
        expect(now).toEqual({
          ...original,
          ...edit,
          ...("activation" in edit ? { someday: false } : {}),
          ...("projectId" in edit ? { areaId: "" } : {}),
        })
      }
      expect(now).toMatchObject(edit)
    }
  )

  it("puts the rest back when it was only touched, finished or renamed", async () => {
    for (const edit of [
      {},
      { status: "completed" },
      { name: "Mine" },
    ] as const) {
      const things = fakeThings({ [ITEM_ID]: fakeItem({ inbox: true }) })
      const f = ready(
        { kind: "things.update_todo", args: { id: ITEM_ID, notes: "eido's" } },
        things.run
      )
      await f.executor.execute(f.id)
      things.touch(ITEM_ID, edit)
      expect(await undone(f)).toEqual({
        status: 200,
        body: { id: f.id, undone: true },
      })
      expect(things.item(ITEM_ID)).toMatchObject({
        ...edit,
        notes: "Old notes",
      })
      s?.cleanup()
      s = undefined
    }
  })

  it("invariant: gives the old words back in the answer when nothing can be put back, and looks again when asked again", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem({ inbox: true }) })
    const f = ready(
      { kind: "things.update_todo", args: { id: ITEM_ID, notes: "eido's" } },
      things.run
    )
    await f.executor.execute(f.id)
    things.touch(ITEM_ID, { notes: "Mine" })
    const edited = { ...things.item(ITEM_ID) }
    const reply = await undone(f)
    expect(reply).toEqual({
      status: 409,
      body: {
        code: "changed_since",
        notPutBack: [{ field: "notes", before: "Old notes" }],
        message: "it was changed again since, so eido left it as it is",
      },
    })
    expect(validateGateApiError(reply.body).ok).toBe(true)
    expect(things.item(ITEM_ID)).toEqual(edited)
    expect(f.actions()).toContain("undo.refused.item_changed")
    expect(await undone(f)).toEqual(reply)
    // The owner puts eido's words back, and Undo works.
    things.touch(ITEM_ID, { notes: "eido's" })
    expect((await undone(f)).status).toBe(200)
    expect(things.item(ITEM_ID).notes).toBe("Old notes")
  })

  it("takes two changes of one to-do back in either order", async () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const things = fakeThings({ [ITEM_ID]: fakeItem() })
      const changes = [
        { id: ITEM_ID, notes: "eido's" },
        { id: ITEM_ID, title: "eido's" },
      ].map((args) =>
        ready({ kind: "things.update_todo", args }, things.run, "auto")
      )
      for (const one of changes) await one.executor.execute(one.id)
      for (const at of order) {
        const one = changes[at]
        if (one === undefined) throw new Error("no change")
        expect((await undone(one)).body).toEqual({ id: one.id, undone: true })
      }
      expect(things.item(ITEM_ID)).toMatchObject({
        name: "Old title",
        notes: "Old notes",
      })
      s?.cleanup()
      s = undefined
    }
  })

  it("does not take back a word someone else wrote while eido was writing", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const f = ready(
      { kind: "things.update_todo", args: { id: ITEM_ID, notes: "eido's" } },
      async (script, argv, options) => {
        const out = await things.run(script, argv, options)
        if (script === "update-todo") things.touch(ITEM_ID, { notes: "Mine" })
        return out
      }
    )
    await f.executor.execute(f.id)
    expect((await undone(f)).body).toMatchObject({
      notPutBack: [{ field: "notes", before: "Old notes" }],
    })
    expect(things.item(ITEM_ID).notes).toBe("Mine")
  })

  it("puts nothing back when it changes again between the read and the write", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const f = ready(
      { kind: "things.update_todo", args: { id: ITEM_ID, notes: "eido's" } },
      (script, argv, options) => {
        if (script === "restore-item") things.touch(ITEM_ID, { name: "Mine" })
        return things.run(script, argv, options)
      }
    )
    await f.executor.execute(f.id)
    expect((await undone(f)).body).toMatchObject({
      code: "changed_since",
      notPutBack: [{ field: "notes", before: "Old notes" }],
    })
    expect(things.item(ITEM_ID)).toMatchObject({
      name: "Mine",
      notes: "eido's",
    })
  })

  it("can be asked again when the item could not be read or the bridge was down", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    let error: Error | undefined
    const f = ready(
      { kind: "things.update_todo", args: { id: ITEM_ID, notes: "eido's" } },
      (script, argv, options) =>
        error === undefined
          ? things.run(script, argv, options)
          : Promise.reject(error)
    )
    await f.executor.execute(f.id)
    for (error of [new Error("timeout"), new SessionUnavailableError()])
      expect((await undone(f)).body).toMatchObject({ code: "unavailable" })
    error = undefined
    expect((await undone(f)).status).toBe(200)
  })

  it("cancels an added to-do only while it is as eido made it", async () => {
    const things = fakeThings()
    const f = ready(
      { kind: "things.add_todo", args: { title: "New one" } },
      things.run
    )
    await f.executor.execute(f.id)
    things.touch(ITEM_ID, { notes: "Mine" })
    expect((await undone(f)).body).toMatchObject({
      notPutBack: [{ field: "status" }],
    })
    expect(things.item(ITEM_ID).status).toBe("open")
  })

  it("is not reopened when an open to-do of the same name has appeared", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const f = ready(
      { kind: "things.complete_todo", args: { id: ITEM_ID } },
      things.run
    )
    await f.executor.execute(f.id)
    things.store.set("Zz9yXw8vUt7sRq6pOn5mLk", fakeItem())
    expect((await undone(f)).body).toMatchObject({
      code: "changed_since",
      notPutBack: [{ field: "status" }],
    })
    expect(things.item(ITEM_ID).status).toBe("completed")
  })
})

describe("what cannot be put back is told, and the rest still is", () => {
  it.each([
    [
      "a day with a time comes back without it",
      { activation: "2027-02-01T09:30" },
      { when: "2027-01-15" },
      { activation: "2027-02-01" },
      [{ field: "time" }],
    ],
    [
      "a day that has passed does not come back",
      { activation: "2026-01-01" },
      { when: "2027-01-15", title: "New" },
      { name: "Old title", activation: "2027-01-15" },
      [{ field: "place" }],
    ],
  ] as const)("%s", async (_, from, args, then, says) => {
    const things = fakeThings({ [ITEM_ID]: fakeItem(from) })
    const f = ready(
      { kind: "things.update_todo", args: { id: ITEM_ID, ...args } },
      things.run
    )
    await f.executor.execute(f.id)
    expect(offered(f.id)).toBe("available")
    expect((await undone(f)).body).toEqual({
      id: f.id,
      undone: true,
      notPutBack: says,
    })
    expect(things.item(ITEM_ID)).toMatchObject(then)
  })
})

describe("invariant: a change that would replace the owner's words is not made while they cannot be kept", () => {
  const words: [string, Partial<FakeItem>, object][] = [
    [
      "notes longer than an undo can hold",
      { notes: "n".repeat(20_001) },
      { notes: "short" },
    ],
    ["a title", {}, { title: "New" }],
    ["tags", { tags: "Home" }, { tags: [] }],
  ]
  it.each(words)("%s", async (_, before, args) => {
    const things = fakeThings({ [ITEM_ID]: fakeItem(before) })
    const long = (before.notes?.length ?? 0) > 0
    const f = ready(
      { kind: "things.update_todo", args: { id: ITEM_ID, ...args } },
      long ? things.run : withoutReads(things.run),
      "auto"
    )
    const original = { ...things.item(ITEM_ID) }
    expect(await f.executor.execute(f.id)).toEqual({
      ok: false,
      code: "old_text_not_kept",
    })
    expect(things.item(ITEM_ID)).toEqual(original)
  })

  it("keeps them from what was asked when the to-do cannot be read after the change", async () => {
    for (const [args, before] of [
      [
        { title: "New", notes: "New", tags: ["a", "b"], deadline: "clear" },
        { due: "2027-01-01" },
      ],
      [{ notes: "New", when: "today" }, { someday: true }],
      [{ notes: "New", when: "tomorrow", area: AREA_ID }, { inbox: true }],
      [{ notes: "New", when: "someday" }, { activation: "2027-02-01" }],
      [
        { notes: "New", when: "2027-01-15", project: PROJECT_ID },
        { inbox: true },
      ],
    ] as const) {
      const things = fakeThings({ [ITEM_ID]: fakeItem(before) })
      const original = seen(things.item(ITEM_ID))
      let wrote = false
      const f = ready(
        {
          kind: "things.update_todo",
          args: { id: ITEM_ID, ...args },
        } as Intent,
        (script, argv, options) => {
          if (wrote && script === "read-item-state") {
            wrote = false
            return Promise.reject(new Error("timeout"))
          }
          wrote = script === "update-todo"
          return things.run(script, argv, options)
        }
      )
      await f.executor.execute(f.id)
      expect((await undone(f)).body).toEqual({ id: f.id, undone: true })
      expect(seen(things.item(ITEM_ID))).toEqual(original)
      s?.cleanup()
      s = undefined
    }
  })

  it("waits for the bridge when the read before the change does not reach it", async () => {
    const things = fakeThings({ [ITEM_ID]: fakeItem() })
    const f = ready(
      { kind: "things.update_todo", args: { id: ITEM_ID, notes: "New" } },
      withoutReads(things.run, new SessionUnavailableError())
    )
    expect(await f.executor.execute(f.id)).toEqual({
      ok: false,
      code: "session_unavailable",
    })
    expect(things.scripts()).toEqual([])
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
    ["a completed to-do being rescheduled", { status: "completed" }, schedule],
    ["a to-do already completed", { status: "completed" }, complete],
    ["a to-do in the Trash", { trashed: true }, complete],
    [
      "a state too long to pass back to the restore script",
      { notes: "n".repeat(70_000), inbox: true },
      complete,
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
  const kept = ({ intent }: (typeof CHANGES)[number]) =>
    intent.kind !== "things.update_todo" ||
    ["title", "notes", "tags"].every((field) => !(field in intent.args))

  it.each(CHANGES.filter(kept))(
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

it("names where an item sat, and what of that no script can put back", async () => {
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
    at({ inToday: true, activation: "2026-01-01" }),
    at({ someday: true }),
    at({ inAnytime: true }),
  ]).toEqual([
    { placement: "2027-01-01", lost: ["time"] },
    { lost: ["place"] },
    { lost: ["place"] },
    { placement: "2027-01-01" },
    { placement: "today" },
    { placement: "someday" },
    { placement: "anytime" },
  ])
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
