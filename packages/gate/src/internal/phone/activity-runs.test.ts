import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { validateGateAuditPage, validateGateUndoRunResult } from "@eido/schemas"
import type { GateAuditPage, Intent } from "@eido/schemas"
import type { ExecutionResult } from "../executor"
import {
  call,
  NOW,
  recordExecuted,
  signIn,
  undoHandler,
} from "../phone-undo-harness"
import { phoneHandler } from "../phone-routes"
import {
  MAIL_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
  THINGS_OPS,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { FIELD_SEPARATOR } from "../things/runner"
import { RUN_GAP_MS, RUN_MOST } from "./activity-runs"

let s: Setup
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  s = setup([
    manifest("gmail", MAIL_OPS),
    manifest(
      "things",
      THINGS_OPS.map((operation) => ({
        ...operation,
        reversibility: "reversible" as const,
      }))
    ),
  ])
  signedAccess(s.db, {
    lines: [{ party: "claude", thing: "area:todos", act: 2 }],
  })
})
afterEach(() => {
  vi.useRealTimers()
  s.cleanup()
})

const restores = { restore: "put it back" }
let made = 0
/** A change that ran, with or without a way back, `after` this long. */
function change(
  kind: Intent["kind"],
  party: "claude" | "eido" = "claude",
  {
    after = 1_000,
    inverse = restores,
  }: { after?: number; inverse?: Record<string, string> | null } = {}
): string {
  vi.setSystemTime(Date.now() + after)
  made++
  const args =
    kind === "things.add_todo" || kind === "things.add_project"
      ? { title: `To-do ${String(made)}` }
      : kind.startsWith("things.")
        ? { id: `t${String(made)}` }
        : { messageIds: [`m${String(made)}`] }
  return recordExecuted(
    s,
    sample(kind, args),
    inverse,
    null,
    party === "eido" ? undefined : party
  )
}

async function open(
  undo: (id: string) => Promise<ExecutionResult> = () =>
    Promise.resolve({ ok: false, code: "unused" }),
  replyMs?: number
) {
  const handler =
    replyMs === undefined
      ? undoHandler(s, undo)
      : phoneHandler({
          gate: () => ({ db: s.db, policy: s.policy, webAuthn: WEBAUTHN }),
          allowedHosts: ["eido.example.invalid"],
          basePath: "/api/gate",
          now: () => NOW,
          undo,
          batchReplyMs: replyMs,
        })
  const cookie = await signIn(s, handler)
  const page = async (query = "view=actions"): Promise<GateAuditPage> => {
    const reply = await call(handler, `/audit?${query}`, cookie, "GET")
    const checked = validateGateAuditPage(reply.body)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value
  }
  const undoAll = async (ids: unknown) => {
    const reply = await call(handler, "/executions/undo", cookie, "POST", {
      ids,
    })
    if (reply.status !== 200) return reply.status
    const checked = validateGateUndoRunResult(reply.body)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value.items.map(({ id, outcome }) => [id, outcome])
  }
  return { handler, cookie, page, undoAll }
}

describe("a run in Activity", () => {
  it("reads as one: who, what, when, what can be undone and what cannot", async () => {
    const first = change("things.add_todo")
    const second = change("things.update_todo")
    const oneWay = change("things.cancel_todo", "claude", { inverse: null })
    const last = change("things.add_todo", "claude", { after: RUN_GAP_MS })
    const { page } = await open()
    const { runs, entries } = await page()
    expect(runs).toEqual([
      {
        id: first,
        party: "claude",
        from: new Date(NOW.getTime() + 1_000).toISOString(),
        to: new Date(NOW.getTime() + 3_000 + RUN_GAP_MS).toISOString(),
        changes: 4,
        kinds: [
          { kind: "things.add_todo", count: 2 },
          { kind: "things.update_todo", count: 1 },
          { kind: "things.cancel_todo", count: 1 },
        ],
        undoIds: [last, second, first],
        undone: 0,
        cannotUndo: [{ kind: "things.cancel_todo", count: 1 }],
      },
    ])
    // Every row about one of them says so, not only the row of the change itself.
    for (const id of [first, second, oneWay, last]) {
      const rows = entries.filter((entry) => entry.target === id)
      expect(rows.length).toBeGreaterThan(1)
      expect(rows.every((entry) => entry.run === first)).toBe(true)
    }
    expect(entries.some((entry) => entry.run === undefined)).toBe(true)
  })

  it("names the newest few of what cannot be undone, where eido knows what they are called", async () => {
    for (let i = 0; i < 5; i++)
      change("things.add_todo", "claude", { inverse: null })
    change("things.cancel_todo", "claude", { inverse: null })
    const { runs, entries } = await (await open()).page()
    const titles = entries.flatMap(({ action, title }) =>
      action === "execute" && title !== undefined ? [title] : []
    )
    expect(titles).toHaveLength(5)
    expect(runs?.[0]?.cannotUndo).toEqual([
      { kind: "things.add_todo", count: 5, titles: titles.slice(0, 3) },
      { kind: "things.cancel_todo", count: 1 },
    ])
  })

  it("calls a to-do that was only named by its id what it was called then", async () => {
    const id = "A".repeat(22)
    const state = ["to do", id, "completed", "Water the beds"].concat([
      "",
      "",
      "",
      "",
      "",
      "",
      "0",
      "0",
      "0",
      "",
      "",
      "end",
    ])
    change("things.complete_todo", "claude", {
      inverse: {
        op: "things.restore",
        for: "things.complete_todo",
        id,
        expected: state.join(FIELD_SEPARATOR),
        status: "open",
      },
    })
    const { entries } = await (await open()).page()
    expect(entries.find(({ action }) => action === "execute")).toMatchObject({
      title: "Water the beds",
      undo: "available",
    })
  })

  it("is paged change by change when it is asked for, by any change in it", async () => {
    const other = change("things.add_todo", "eido")
    const ids = Array.from({ length: 70 }, () => change("things.add_todo"))
    change("things.add_todo", "claude", { after: RUN_GAP_MS + 1 })
    const alone = change("email.archive", "eido", { after: RUN_GAP_MS + 1 })
    const { page, handler, cookie } = await open()
    const first = await page(`run=${ids[30] ?? ""}`)
    expect(first.runs).toMatchObject([{ id: ids[0], changes: 70 }])
    expect(first.entries).toHaveLength(50)
    const second = await page(
      `run=${ids[0] ?? ""}&before=${String(first.nextBefore)}`
    )
    expect(second.nextBefore).toBeUndefined()
    const all = [...first.entries, ...second.entries]
    expect(all.map(({ target }) => target)).toEqual([...ids].reverse())
    expect(all.every(({ undo, run }) => undo && run === ids[0])).toBe(true)
    expect(all.map(({ target }) => target)).not.toContain(other)

    const one = await page(`run=${alone}`)
    expect(one.entries.map(({ target }) => target)).toEqual([alone])
    expect(one.runs).toBeUndefined()
    expect(await page("run=nothing")).toEqual({ entries: [] })
    const both = await call(
      handler,
      `/audit?run=${alone}&view=actions`,
      cookie,
      "GET"
    )
    expect(both.status).toBe(400)
  })

  it("ends at a longer pause, and never mixes two parties however they take turns", async () => {
    const a1 = change("things.add_todo")
    const b1 = change("email.archive", "eido")
    const a2 = change("things.add_todo")
    const b2 = change("email.archive", "eido")
    change("things.add_todo", "claude", { after: RUN_GAP_MS + 1 })
    const { runs } = await (await open()).page()
    expect(
      runs?.map(({ id, party, undoIds }) => ({ id, party, undoIds }))
    ).toEqual(
      expect.arrayContaining([
        { id: a1, party: "claude", undoIds: [a2, a1] },
        { id: b1, party: "eido", undoIds: [b2, b1] },
      ])
    )
    expect(runs).toHaveLength(2)
  })

  it("leaves a change on its own alone", async () => {
    change("things.add_todo")
    const { runs, entries } = await (await open()).page()
    expect(runs).toBeUndefined()
    expect(entries.some((entry) => entry.run !== undefined)).toBe(false)
  })

  it("is told whole on a page that holds one row of it, and splits a long one the same way on each", async () => {
    const ids = Array.from({ length: RUN_MOST + 3 }, () =>
      change("things.add_todo", "claude", { after: 10 })
    )
    const { page } = await open()
    const newest = await page("view=automatic&limit=1")
    expect(newest.runs).toMatchObject([
      { id: ids[RUN_MOST], changes: 3, undoIds: ids.slice(RUN_MOST).reverse() },
    ])
    const seen = new Set<string>()
    let before: number | undefined
    do {
      const one = await page(
        `view=automatic&limit=50${before === undefined ? "" : `&before=${String(before)}`}`
      )
      for (const run of one.runs ?? []) seen.add(JSON.stringify(run))
      before = one.nextBefore
    } while (before !== undefined)
    expect(seen.size).toBe(2)
    expect(
      [...seen].some((run) => run.includes(`"id":"${ids[0] ?? ""}"`))
    ).toBe(true)
  }, 30_000)
})

describe("undoing a whole run", () => {
  it("takes each change back through its own undo, newest first, and says how each stands", async () => {
    const ids = [
      change("things.add_todo"),
      change("things.update_todo"),
      change("things.add_todo"),
      change("things.add_todo"),
    ]
    const [first = "", second = "", third = "", fourth = ""] = ids
    const asked: string[] = []
    const codes: Record<string, string> = {
      [second]: "item_changed",
      [third]: "outcome_unknown",
      [fourth]: "session_unavailable",
    }
    const { undoAll } = await open((id) => {
      asked.push(id)
      const code = codes[id]
      return Promise.resolve(
        code === undefined
          ? { ok: true, upstreamRef: null, result: {} }
          : { ok: false, code }
      )
    })
    expect(await undoAll([first, second, third, fourth, "nothing"])).toEqual([
      [first, "undone"],
      [second, "cannot"],
      [third, "unknown"],
      [fourth, "unavailable"],
      ["nothing", "undone"],
    ])
    expect(asked).toEqual([fourth, third, second, first, "nothing"])
  })

  it("does not wait for a long run, and lets nobody undo one of them meanwhile", async () => {
    const older = change("things.add_todo")
    const newer = change("things.add_todo")
    const asked: string[] = []
    let finish = (): void => undefined
    const { undoAll } = await open((id) => {
      asked.push(id)
      return new Promise((resolve) => {
        finish = () => {
          resolve({ ok: true, upstreamRef: null, result: {} })
        }
      })
    }, 5)
    const running = [
      [older, "running"],
      [newer, "running"],
    ]
    expect(await undoAll([older, newer])).toEqual(running)
    expect(await undoAll([older, newer])).toEqual(running)
    expect(asked).toEqual([newer])
    finish()
    await vi.waitFor(() => {
      expect(asked).toEqual([newer, older])
    })
    finish()
  })

  it("goes on past one whose undo breaks, and undoes nothing twice", async () => {
    const older = change("things.add_todo")
    const newer = change("things.add_todo")
    const { undoAll } = await open((id) =>
      id === newer
        ? Promise.reject(new Error("broken"))
        : Promise.resolve({ ok: true, upstreamRef: null, result: {} })
    )
    s.db
      .prepare(
        "INSERT INTO execution_undos (intent_id, upstream_ref, result, audit_seq) SELECT intent_id, NULL, '{}', audit_seq FROM executions WHERE intent_id = ?"
      )
      .run(older)
    expect(await undoAll([older, newer, newer])).toEqual([
      [older, "already_undone"],
      [newer, "unknown"],
    ])
  })

  it("refuses a body it cannot read, and anyone without a session", async () => {
    const { undoAll, handler } = await open()
    for (const ids of [undefined, [], [1], Array(RUN_MOST + 1).fill("x")])
      expect(await undoAll(ids)).toBe(400)
    expect(
      (
        await call(handler, "/executions/undo", undefined, "POST", {
          ids: ["x"],
        })
      ).status
    ).toBe(401)
  })
})
