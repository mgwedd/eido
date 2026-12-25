import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Intent } from "@eido/schemas"
import { recordExecuted } from "../phone-undo-harness"
import {
  auditRows,
  MAIL_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { RUN_GAP_MS } from "./activity-runs"
import { MANY } from "../push-notify"
import { MANY_WITHIN_MS, manyChanges } from "./many-changes"

const NOW = new Date("2030-01-01T12:00:00Z")

let s: Setup
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  s = setup([manifest("gmail", MAIL_OPS), manifest("things", THINGS_OPS)])
  rules(2)
})
afterEach(() => {
  vi.useRealTimers()
  s.cleanup()
})

const rules = (act: 1 | 2) => {
  signedAccess(s.db, { lines: [{ party: "claude", thing: "area:todos", act }] })
}

let made = 0
function change(
  after = 1_000,
  party: "claude" | "eido" = "claude",
  kind: Intent["kind"] = "things.add_todo"
): string {
  vi.setSystemTime(Date.now() + after)
  made++
  return recordExecuted(
    s,
    sample(
      kind,
      kind === "things.add_todo"
        ? { title: `To-do ${String(made)}` }
        : { messageIds: [`m${String(made)}`] }
    ),
    null,
    null,
    party === "eido" ? undefined : party
  )
}

describe("many changes nobody was asked about", () => {
  it("are told once they are a hundred in ten minutes, once for the run however long it goes on", () => {
    const many = manyChanges(s.db)
    const first = change()
    expect(many(first)).toBeUndefined()
    const told = Array.from({ length: MANY + 40 }, () => many(change()))
    expect(told.findIndex((one) => one !== undefined)).toBe(MANY - 2)
    expect(told.filter((one) => one !== undefined)).toEqual([
      { party: "claude", area: "todos", run: first },
    ])
    expect(
      auditRows(s.db).filter(({ action }) => action === "changes.many")
    ).toMatchObject([{ actor: "gate", target: "claude" }])
  }, 30_000)

  it("are told again for the next run, and not again for the same one after a restart", () => {
    const count = (
      many: ReturnType<typeof manyChanges>,
      changes: number,
      after?: number
    ) =>
      Array.from({ length: changes }, (_, i) =>
        many(change(i === 0 ? after : 10))
      ).filter((one) => one !== undefined).length
    expect(count(manyChanges(s.db), MANY + 5)).toBe(1)
    const many = manyChanges(s.db)
    expect(count(many, 5)).toBe(0)
    expect(count(many, MANY + 5, RUN_GAP_MS + 1)).toBe(1)
  }, 30_000)

  it("are not told when they are spread out, too few, or the owner approved them", () => {
    const many = manyChanges(s.db)
    const slow = MANY_WITHIN_MS / (MANY - 2)
    for (let i = 0; i < MANY + 5; i++)
      expect(many(change(slow))).toBe(undefined)
    vi.setSystemTime(Date.now() + RUN_GAP_MS + 1)
    for (let i = 0; i < MANY - 1; i++) expect(many(change(1))).toBe(undefined)
    rules(1)
    for (let i = 0; i < 5; i++) expect(many(change(1))).toBe(undefined)
    expect(many("nothing")).toBeUndefined()
  }, 30_000)

  it("are counted for each party alone, and name no area when there are two", () => {
    const many = manyChanges(s.db)
    const told = Array.from({ length: MANY }, (_, i) => [
      many(
        change(10, "eido", i % 2 === 0 ? "email.archive" : "things.add_todo")
      ),
      i < 10 ? many(change(10)) : undefined,
    ]).flat()
    const [first] = s.db
      .prepare("SELECT intent_id FROM executions ORDER BY audit_seq")
      .all()
    expect(told.filter((one) => one !== undefined)).toEqual([
      { party: "eido", run: first?.["intent_id"] },
    ])
  }, 30_000)
})
