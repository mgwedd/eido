import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { GateAppleReminderList, GateThingsTodoItem } from "@eido/schemas"
import { watchReminders } from "./apple/apple-adapter"
import type { AppleReads } from "./apple/apple-adapter"
import { issueNonce, verifyApproval } from "./approvals"
import {
  intentHistory,
  intentStatus,
  pendingIntents,
  propose,
  remoteIntentStatus,
} from "./intents"
import type { GateRequest, Reply } from "./http"
import type { IntentKind } from "./policy"
import { OPENED_HOLD_MS } from "./settled"
import { FIELD_SEPARATOR, RECORD_SEPARATOR, ThingsError } from "./things/runner"
import type { ThingsReads } from "./things/things-adapter"
import { thingsRoute } from "./things/things-routes"
import {
  LOOKS_PER_RUN,
  LOOK_AFTER_MS,
  LOOK_AGAIN_MS,
  watchThings,
} from "./things/things-settled"
import {
  THINGS_OPS,
  WEBAUTHN,
  auditRows,
  manifest,
  sample,
  setup,
  signedAccess,
} from "./test-fixtures"
import type { Setup } from "./test-fixtures"

const MINUTE = 60_000

let s: Setup
/** What Things holds: the to-dos by id, which of them Today lists, and the titles of some. */
let todos: Map<string, GateThingsTodoItem["status"]>
let listed: Set<string>
let titles: Map<string, string>
let asked: string[]
let failing: boolean
let things: ThingsReads

const wait = (ms: number) => vi.setSystemTime(Date.now() + ms)
/** One row as the scripts write it: a title goes in as it is, separators and all. */
const row = (id: string) =>
  [
    id,
    titles.get(id) ?? `Synthetic ${id}`,
    todos.get(id) ?? "open",
    ...Array<string>(8).fill(""),
  ].join(FIELD_SEPARATOR)

beforeEach(() => {
  s = setup([
    manifest("things", THINGS_OPS),
    manifest("apple-eventkit", [
      {
        name: "complete_reminder",
        intentKind: "apple.reminder_complete",
        reversibility: "irreversible",
        defaultTier: "approval",
      },
    ]),
  ])
  vi.useFakeTimers({ toFake: ["Date"] })
  todos = new Map()
  listed = new Set()
  titles = new Map()
  asked = []
  failing = false
  things = watchThings(
    (script, args = []) => {
      const [arg = ""] = args
      asked.push(`${script} ${arg}`)
      if (script === "list-todos")
        return Promise.resolve(
          arg === "Today" ? [...listed].map(row).join(RECORD_SEPARATOR) : ""
        )
      if (failing)
        return Promise.reject(new ThingsError("things_unavailable", "down"))
      return Promise.resolve(
        script === "get-todo" && todos.has(arg) ? row(arg) : ""
      )
    },
    { db: s.db, now: Date.now }
  )
})
afterEach(() => {
  s.cleanup()
  vi.useRealTimers()
})

function waiting(
  kind: IntentKind,
  args: Record<string, unknown> = {},
  remote = false
): string {
  const result = propose(s.db, s.policy, {
    intent: sample(kind, args),
    origin: "reactive",
    ...(remote ? { party: "claude" } : {}),
  })
  if (!result.ok || result.state !== "pending")
    throw new Error(`${kind} is not waiting`)
  return result.intentId
}

const stateOf = (id: string) => intentStatus(s.db, id)?.state
const reasonOf = (id: string) => intentHistory(s.db, id).at(-1)?.reason

const get = (path: string): GateRequest => ({
  method: "GET",
  path,
  query: new URLSearchParams(),
  headers: {},
  body: () => Promise.reject(new Error("no body")),
})
/** A read as core makes it, and the look it may start. */
async function coreReads(path: string): Promise<Reply | undefined> {
  const reply = await thingsRoute(get(path), s.db, things)
  for (let i = 0; i < 40; i++) await new Promise((next) => setImmediate(next))
  return reply
}

describe("a to-do that Things says is settled", () => {
  it.each([
    ["things.complete_todo", "completed", "todo_completed"],
    ["things.complete_todo", "canceled", "todo_canceled"],
    ["things.cancel_todo", "canceled", "todo_canceled"],
    ["things.cancel_todo", "completed", "todo_completed"],
  ] as const)(
    "%s leaves the queue when it is %s",
    async (kind, status, why) => {
      const id = waiting(kind)
      todos.set("todo-1", status)
      wait(OPENED_HOLD_MS + MINUTE)
      await coreReads("/things/items/todo-1")
      expect(stateOf(id)).toBe("rejected")
      expect(pendingIntents(s.db)).toEqual([])
      expect(intentHistory(s.db, id).at(-1)).toMatchObject({
        from: "pending",
        to: "rejected",
        actor: "system",
        reason: why,
      })
      expect(
        auditRows(s.db).filter(
          (row) => row.actor === "system" && row.target === id
        )
      ).toEqual([expect.objectContaining({ action: "intent.transition" })])
    }
  )

  it.each(["things.update_todo", "things.schedule_todo"] as const)(
    "%s still waits: a finished to-do can still be changed",
    async (kind) => {
      const id = waiting(kind)
      todos.set("todo-1", "completed")
      wait(OPENED_HOLD_MS + MINUTE)
      await coreReads("/things/items/todo-1")
      expect(stateOf(id)).toBe("pending")
    }
  )

  it("goes too while an altered proposal waits, which itself stays", async () => {
    const broken = waiting("things.complete_todo", { id: "todo-2" })
    const pointed = waiting("things.complete_todo", { id: "todo-3" })
    const id = waiting("things.complete_todo")
    const alter = (one: string, json: string) =>
      s.db
        .prepare("UPDATE intents SET payload_json = ? WHERE id = ?")
        .run(json, one)
    alter(broken, "not json")
    alter(
      pointed,
      JSON.stringify(sample("things.complete_todo", { id: "todo-1" }))
    )
    todos.set("todo-1", "completed")
    wait(OPENED_HOLD_MS + MINUTE)
    await coreReads("/things/items/todo-1")
    expect([id, broken, pointed].map(stateOf)).toEqual([
      "rejected",
      "pending",
      "pending",
    ])
  })

  it("leaves proposals about another to-do, or that name none, alone", async () => {
    const other = waiting("things.complete_todo", { id: "todo-2" })
    const project = waiting("things.add_project")
    const open = waiting("things.complete_todo", { id: "todo-3" })
    todos.set("todo-1", "completed")
    todos.set("todo-3", "open")
    wait(OPENED_HOLD_MS + MINUTE)
    await coreReads("/things/items/todo-1")
    await coreReads("/things/items/todo-3")
    expect([other, project, open].map(stateOf)).toEqual([
      "pending",
      "pending",
      "pending",
    ])
  })

  it("text in another to-do that looks like a row about this one changes nothing", async () => {
    const id = waiting("things.complete_todo")
    todos.set("todo-1", "open")
    todos.set("todo-2", "open")
    const forged = ["todo-1", "x", "completed", ...Array<string>(8).fill("")]
    titles.set(
      "todo-2",
      `Milk${RECORD_SEPARATOR}${forged.join(FIELD_SEPARATOR)}${RECORD_SEPARATOR}`
    )
    listed.add("todo-2")
    wait(OPENED_HOLD_MS + MINUTE)
    const list = await coreReads("/things/lists/Today")
    // The list does read as if the first to-do were done, which is why it is no evidence.
    expect(list?.body).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: "todo-1", status: "completed" }),
      ]) as unknown,
    })
    await coreReads("/things/items/todo-2")
    expect(stateOf(id)).toBe("pending")
  })

  it.each([
    `Milk${FIELD_SEPARATOR}completed`,
    `Milk${FIELD_SEPARATOR}completed${RECORD_SEPARATOR}`,
  ])("its own title cannot say it is done (%j)", async (title) => {
    const id = waiting("things.complete_todo")
    todos.set("todo-1", "open")
    titles.set("todo-1", title)
    wait(OPENED_HOLD_MS + MINUTE)
    const item = await coreReads("/things/items/todo-1")
    // Its row is not whole, so nothing in it is taken for what it stands for.
    expect(item?.status).toBe(404)
    expect(stateOf(id)).toBe("pending")
  })

  it("a to-do Things does not find proves nothing", async () => {
    const id = waiting("things.complete_todo")
    wait(OPENED_HOLD_MS + MINUTE)
    expect((await coreReads("/things/items/todo-1"))?.status).toBe(404)
    expect(stateOf(id)).toBe("pending")
  })

  it("never fails the read that found it", async () => {
    const id = waiting("things.complete_todo")
    todos.set("todo-1", "completed")
    wait(OPENED_HOLD_MS + MINUTE)
    s.db.exec(
      "CREATE TRIGGER refuse BEFORE UPDATE ON intents BEGIN SELECT RAISE(ABORT, 'refused'); END"
    )
    expect((await coreReads("/things/items/todo-1"))?.status).toBe(200)
    expect(stateOf(id)).toBe("pending")
  })

  it("gives the remote assistant no reason", async () => {
    signedAccess(s.db, { dial: 1 })
    const id = waiting("things.complete_todo", {}, true)
    todos.set("todo-1", "completed")
    wait(OPENED_HOLD_MS + MINUTE)
    await coreReads("/things/items/todo-1")
    expect(remoteIntentStatus(s.db, id, "claude")).toStrictEqual({
      state: "rejected",
    })
  })
})

describe("a card the owner has open", () => {
  it("is not pulled away while it can be signed, and goes once it is left alone", async () => {
    const id = waiting("things.complete_todo")
    todos.set("todo-1", "completed")
    wait(OPENED_HOLD_MS + MINUTE)
    const opened = issueNonce(s.db, id)
    await coreReads("/things/items/todo-1")
    wait(OPENED_HOLD_MS - MINUTE)
    await coreReads("/things/items/todo-1")
    expect(stateOf(id)).toBe("pending")
    const nonce = s.db.prepare("SELECT current_nonce FROM intents").get()
    expect(nonce?.["current_nonce"]).toBe(opened.ok && opened.nonce)

    wait(2 * MINUTE)
    await coreReads("/things/items/todo-1")
    expect(stateOf(id)).toBe("rejected")
  })

  it("a signature that comes after it left approves nothing", async () => {
    const id = waiting("things.complete_todo")
    const opened = issueNonce(s.db, id)
    if (!opened.ok) throw new Error("not opened")
    todos.set("todo-1", "completed")
    wait(OPENED_HOLD_MS + MINUTE)
    await coreReads("/things/items/todo-1")
    const late = verifyApproval(s.db, WEBAUTHN, {
      intentId: id,
      nonce: opened.nonce,
      assertion: {
        credentialId: "AA",
        authenticatorData: "AA",
        clientDataJSON: "AA",
        signature: "AA",
      },
    })
    expect(late.ok).toBe(false)
    expect(auditRows(s.db).at(-1)?.action).toBe("approval.refused.not_pending")
    expect(stateOf(id)).toBe("rejected")
  })
})

describe("looking a waiting proposal's to-do up", () => {
  it("asks by id once it has not been in a list for a while, and never without one waiting", async () => {
    todos.set("todo-1", "completed")
    await coreReads("/things/lists/Today")
    wait(LOOK_AFTER_MS + MINUTE)
    await coreReads("/things/lists/Today")
    expect(asked).toEqual(["list-todos Today", "list-todos Today"])

    const id = waiting("things.complete_todo")
    await coreReads("/things/lists/Today")
    expect(stateOf(id)).toBe("pending")
    wait(LOOK_AFTER_MS)
    await coreReads("/things/lists/Today")
    expect(asked.slice(3)).toEqual(["list-todos Today", "get-todo todo-1"])
    expect(stateOf(id)).toBe("rejected")
    expect(auditRows(s.db)).toContainEqual(
      expect.objectContaining({ actor: "system", action: "things.read.items" })
    )
  })

  it("does not ask for a to-do that is still in a list", async () => {
    const id = waiting("things.complete_todo")
    todos.set("todo-1", "open")
    listed.add("todo-1")
    for (let run = 0; run < 6; run++) {
      await coreReads("/things/lists/Today")
      wait(10 * MINUTE)
    }
    expect(new Set(asked)).toEqual(new Set(["list-todos Today"]))
    expect(stateOf(id)).toBe("pending")
  })

  it("asks for one that is still open hourly", async () => {
    waiting("things.complete_todo")
    todos.set("todo-1", "open")
    await coreReads("/things/lists/Today")
    wait(LOOK_AFTER_MS + MINUTE)
    await coreReads("/things/lists/Today")
    expect(asked.slice(2)).toEqual(["get-todo todo-1"])

    asked = []
    wait(LOOK_AGAIN_MS - MINUTE)
    await coreReads("/things/lists/Today")
    expect(asked).toEqual(["list-todos Today"])
    wait(MINUTE)
    await coreReads("/things/lists/Today")
    expect(asked.slice(1)).toEqual(["list-todos Today", "get-todo todo-1"])
  })

  it("asks for at most a few at a time and stops at the first failure", async () => {
    for (let n = 0; n < LOOKS_PER_RUN + 2; n++)
      waiting("things.complete_todo", { id: `todo-${String(n)}` })
    await coreReads("/things/lists/Today")
    wait(LOOK_AFTER_MS + MINUTE)
    asked = []
    await coreReads("/things/lists/Today")
    expect(asked.filter((read) => read.startsWith("get-todo"))).toHaveLength(
      LOOKS_PER_RUN
    )
    failing = true
    asked = []
    await coreReads("/things/lists/Today")
    expect(asked).toEqual([
      "list-todos Today",
      `get-todo todo-${String(LOOKS_PER_RUN)}`,
    ])
    expect(pendingIntents(s.db)).toHaveLength(LOOKS_PER_RUN + 2)
  })

  it("asks nothing once the owner turned Things off", async () => {
    waiting("things.complete_todo")
    todos.set("todo-1", "completed")
    await coreReads("/things/lists/Today")
    wait(LOOK_AFTER_MS + MINUTE)
    asked = []
    const reading = things.listTodos("Today")
    s.db.exec("UPDATE connectors SET enabled = 0 WHERE name = 'things'")
    await reading
    for (let i = 0; i < 40; i++) await new Promise((next) => setImmediate(next))
    expect(asked).toEqual(["list-todos Today"])
  })
})

describe("a reminder that is already completed", () => {
  const reminder = (id: string, completed: boolean) => ({
    id,
    listId: "list-1",
    title: "Synthetic reminder",
    notes: null,
    due: null,
    completed,
    completedAt: null,
    modifiedAt: null,
  })
  const reads = (reminders: GateAppleReminderList["reminders"]): AppleReads =>
    watchReminders(
      {
        listCalendars: () => Promise.resolve({ calendars: [], skipped: 0 }),
        listReminderLists: () => Promise.resolve({ calendars: [], skipped: 0 }),
        listEvents: () => Promise.resolve({ events: [], skipped: 0 }),
        listReminders: () => Promise.resolve({ reminders, skipped: 0 }),
      },
      { db: s.db, now: Date.now }
    )
  const waitingReminder = (id: string) =>
    waiting("apple.reminder_complete", { id })

  it("lets go of the proposal to complete it, and of no other", async () => {
    const done = waitingReminder("reminder-1")
    const open = waitingReminder("reminder-2")
    const missing = waitingReminder("reminder-3")
    const sameIdInThings = waiting("things.complete_todo", { id: "reminder-1" })
    wait(OPENED_HOLD_MS + MINUTE)
    const listing = reads([
      reminder("reminder-1", true),
      reminder("reminder-2", false),
    ])
    const list = await listing.listReminders("list-1", "2026-12-01T00:00:00Z")
    expect(list.reminders).toHaveLength(2)
    expect([done, open, missing, sameIdInThings].map(stateOf)).toEqual([
      "rejected",
      "pending",
      "pending",
      "pending",
    ])
    expect(reasonOf(done)).toBe("reminder_completed")
  })
})
