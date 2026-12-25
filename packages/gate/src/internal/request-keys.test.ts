import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  decidePending,
  editIntent,
  propose,
  renewIntent,
  transition,
} from "./intents"
import type { ProposeInput } from "./intents"
import { openRules } from "./assistant/rules.test-support"
import { bindRequestKey, callHash, findRequestKey } from "./request-keys"
import { auditRows, sample, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

const DAY = 86_400_000

let s: Setup
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  s = setup()
})
afterEach(() => {
  s.cleanup()
  vi.useRealTimers()
})

const FORWARD = sample("email.forward")
const key = (call: unknown = "forward", name = "retry-0001") => ({
  key: name,
  call: callHash(call),
})
const ask = (input: Partial<ProposeInput> = {}) =>
  propose(s.db, s.policy, {
    intent: FORWARD,
    origin: "reactive",
    requestKey: key(),
    ...input,
  })
function stored(input: Partial<ProposeInput> = {}): string {
  const result = ask(input)
  if (!result.ok) throw new Error(result.code)
  return result.intentId
}
const count = () =>
  Number(s.db.prepare("SELECT COUNT(*) AS n FROM intents").get()?.["n"])

describe("invariant: one request key is one proposal and at most one run", () => {
  const LIFE: Record<string, (id: string) => string | undefined> = {
    pending: () => undefined,
    approved: (id) => {
      decidePending(s.db, id, "approved", "approver")
      return undefined
    },
    executed: (id) => {
      decidePending(s.db, id, "approved", "approver")
      transition(s.db, id, "executed", "executor")
      return undefined
    },
    failed: (id) => {
      decidePending(s.db, id, "approved", "approver")
      transition(s.db, id, "failed", "executor", "upstream_error")
      return undefined
    },
    rejected: (id) => {
      decidePending(s.db, id, "rejected", "approver", { reason: "not_needed" })
      return undefined
    },
  }

  it.each(Object.keys(LIFE))(
    "answers with the same proposal while it is %s",
    (state) => {
      const id = stored()
      LIFE[state]?.(id)
      const rows = auditRows(s.db).length
      expect(ask()).toMatchObject({
        ok: true,
        repeated: true,
        intentId: id,
        state,
      })
      expect(count()).toBe(1)
      expect(auditRows(s.db)).toHaveLength(rows)
    }
  )

  it("answers with it once its time is up, though a call without the key would make a new one", () => {
    const id = stored()
    vi.setSystemTime(Date.now() + 7 * DAY)
    expect(ask()).toMatchObject({
      repeated: true,
      intentId: id,
      state: "rejected",
    })
    const fresh = propose(s.db, s.policy, {
      intent: FORWARD,
      origin: "reactive",
    })
    expect(fresh).toMatchObject({ ok: true, state: "pending" })
    expect(fresh.ok && fresh.intentId).not.toBe(id)
  })

  it("follows the owner's edit, and what they put up again after it lapsed", () => {
    const id = stored()
    const edited = editIntent(
      s.db,
      s.policy,
      id,
      sample("email.forward", { to: ["ada@example.com"] }),
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect(ask()).toMatchObject({ intentId: edited.intentId, state: "pending" })
    vi.setSystemTime(Date.now() + 7 * DAY)
    expect(ask()).toMatchObject({ state: "rejected" })
    const again = renewIntent(s.db, s.policy, edited.intentId, Date.now())
    if (!again.ok) throw new Error(again.code)
    expect(ask()).toMatchObject({ intentId: again.intentId, state: "pending" })
  })

  it("refuses the key for anything else, and stores nothing", () => {
    stored()
    expect(ask({ requestKey: key("another") })).toMatchObject({
      ok: false,
      code: "key_reused",
      errors: ["this request key already names a different proposal"],
    })
    expect(count()).toBe(1)
  })

  describe("a connector's", () => {
    const TODO = sample("things.complete_todo")
    const claude = (name: string, call: unknown = "todo") => ({
      intent: TODO,
      party: "claude",
      requestKey: key(call, name),
    })
    beforeEach(() => openRules(s.db, 1))

    it("keys are apart from eido's own", () => {
      const own = stored()
      const theirs = stored(claude("retry-0001"))
      expect(theirs).not.toBe(own)
      expect(ask()).toMatchObject({ intentId: own })
      expect(ask(claude("retry-0001"))).toMatchObject({ intentId: theirs })
    })

    it("new key for a change that waits already names that one, for good", () => {
      const id = stored(claude("retry-0001"))
      expect(ask(claude("retry-0002"))).toMatchObject({
        ok: true,
        intentId: id,
      })
      decidePending(s.db, id, "rejected", "approver", { reason: "not_needed" })
      expect(ask(claude("retry-0002"))).toMatchObject({
        repeated: true,
        intentId: id,
        state: "rejected",
      })
      expect(count()).toBe(1)
    })
  })

  it("leaves a key free when what it named could not be stored", () => {
    expect(ask({ intent: { kind: "email.forward" } })).toMatchObject({
      ok: false,
      code: "invalid_payload",
    })
    expect(findRequestKey(s.db, "eido", key())).toBeUndefined()
    expect(stored()).toBeTruthy()
  })

  it("stores the key with the proposal or neither", () => {
    s.db.exec(
      "CREATE TRIGGER full BEFORE INSERT ON request_keys BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    )
    expect(() => ask()).toThrow("disk full")
    expect(count()).toBe(0)
  })

  it("never lets a stored key be changed or freed", () => {
    const id = stored()
    expect(() => s.db.exec("DELETE FROM request_keys")).toThrow("append-only")
    expect(() => s.db.exec("UPDATE request_keys SET call_hash = 'x'")).toThrow(
      "append-only"
    )
    expect(() => bindRequestKey(s.db, "eido", key("another"), id)).toThrow()
  })

  it("puts no key and no content into the audit log", () => {
    stored()
    expect(JSON.stringify(auditRows(s.db))).not.toContain("retry-0001")
  })
})

describe("callHash", () => {
  it("does not depend on the order of the fields, and takes what has no canonical form", () => {
    expect(callHash({ a: 1, b: 2 })).toBe(callHash({ b: 2, a: 1 }))
    expect(callHash({ a: 1 })).not.toBe(callHash({ a: 2 }))
    expect(callHash({ a: undefined, n: NaN })).toMatch(/^[0-9a-f]{64}$/)
  })
})
