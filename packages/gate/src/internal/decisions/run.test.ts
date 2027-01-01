import type { GateAccessRules, Intent } from "@eido/schemas"
import {
  ACCESS_AREAS,
  CLOSED_RULES,
  KIND_ACCESS,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import { tapApproval } from "../approvals"
import { createExecutor } from "../executor"
import * as checkpoint from "../control-checkpoint"
import {
  expireAllClosed,
  intentStatus,
  propose,
  remoteIntentStatus,
} from "../intents"
import type { ProposeInput } from "../intents"
import {
  auditRows,
  passkeyApprover,
  sample,
  setup,
  shownNow,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import * as layersModule from "../access/layers"
import { THINGS_WRITERS } from "../things/things-writers"
import { ownerApproved, runProblem } from "./run"

let current: Setup | undefined
afterEach(() => {
  vi.restoreAllMocks()
  current?.cleanup()
  current = undefined
})

/** What stands in for rules that cannot be read: nothing is open to anyone. */
const OUT_OF_REACH = { verified: false, chosen: false, layers: [CLOSED_RULES] }

/** Rules that let the connector do `act` in every area, with these lines on top. */
const every = (
  act: 0 | 1 | 2,
  ...more: Omit<GateAccessRules["lines"][number], "party">[]
): Partial<GateAccessRules> => ({
  lines: [
    ...ACCESS_AREAS.map((area) => ({ thing: `area:${area}`, act })),
    ...more,
  ].map((line) => ({ party: "claude", ...line })),
})

function made(act: 1 | 2, connectors?: Parameters<typeof setup>[0]) {
  const s = setup(connectors)
  current = s
  signedAccess(s.db, every(act))
  const add = (extra: Partial<ProposeInput> = {}) => {
    const stored = propose(s.db, s.policy, {
      intent: sample("things.add_todo"),
      origin: "reactive",
      party: "claude",
      ...extra,
    })
    if (!stored.ok) throw new Error(stored.code)
    return stored.intentId
  }
  const problem = (id: string, intent: Intent = sample("things.add_todo")) => {
    const row = s.db
      .prepare(
        "SELECT payload_hash, tier, injection_reasons_json FROM intents WHERE id = ?"
      )
      .get(id)
    const flag = row?.["injection_reasons_json"]
    return runProblem(
      s.db,
      {
        id,
        hash: String(row?.["payload_hash"]),
        tier: String(row?.["tier"]),
        injectionJson: typeof flag === "string" ? flag : null,
      },
      intent
    )
  }
  return { s, add, problem }
}

describe("a step nobody was asked about", () => {
  it("runs while the rules still let it, and asks or stops once they do not", () => {
    const { s, add, problem } = made(2)
    const id = add()
    expect(problem(id)).toBeUndefined()
    signedAccess(s.db, every(1))
    expect(problem(id)).toBe("asks_now")
    signedAccess(s.db, every(0))
    expect(problem(id)).toBe("closed")
  })

  it("never runs when its kind may not, or an email without the mark of the rule that let it go", () => {
    const { s, add, problem } = made(2)
    const id = add()
    for (const kind of ["calendar.create", "file.delete"] as const)
      expect(problem(id, sample(kind))).toBe("invalid_state")
    s.db.prepare("UPDATE intents SET kind = 'email.send' WHERE id = ?").run(id)
    expect(problem(id, sample("email.send"))).toBe("invalid_state")
  })

  it("waits while the rules cannot be read, and is not taken for closed", () => {
    const { s, add, problem } = made(1)
    const id = add()
    // Nothing is open to anyone in the rules that stand in for ones out of reach.
    vi.spyOn(layersModule, "accessState").mockReturnValue(OUT_OF_REACH)
    vi.spyOn(checkpoint, "requireControlState").mockImplementation(() => {
      throw new checkpoint.ControlStateError("keychain_locked")
    })
    expect(() => expireAllClosed(s.db)).toThrow("keychain_locked")
    expect(() => tapApproval(s.db, id, shownNow(s.db, id))).toThrow(
      "keychain_locked"
    )
    expect(intentStatus(s.db, id)?.state).toBe("pending")
    vi.restoreAllMocks()
    expect(tapApproval(s.db, id, shownNow(s.db, id))).toMatchObject({
      ok: true,
    })
    vi.spyOn(layersModule, "accessState").mockReturnValue(OUT_OF_REACH)
    vi.spyOn(checkpoint, "requireControlState").mockImplementation(() => {
      throw new checkpoint.ControlStateError("keychain_locked")
    })
    expect(problem(id)).toBe("connector_unavailable")
    vi.spyOn(checkpoint, "requireControlState").mockImplementation(() => {
      throw new TypeError("broken")
    })
    expect(() => problem(id)).toThrow("broken")
  })
})

describe("a step the owner said yes to", () => {
  it("runs on a tap where a tap is enough, and only for the words they tapped", () => {
    const { s, add, problem } = made(1)
    const id = add()
    expect(problem(id)).toBe("missing_approval")
    expect(tapApproval(s.db, id, shownNow(s.db, id))).toMatchObject({
      ok: true,
    })
    expect(problem(id)).toBeUndefined()
    s.db.prepare("UPDATE tap_approvals SET payload_hash = 'other'").run()
    expect(problem(id)).toBe("missing_approval")
  })

  it("invariant: a tap on record never lets a step run that takes the passkey, by its kind or by where it came from", () => {
    const { s, add, problem } = made(1)
    const flagged = add({ injection: { reasons: ["fence-tag"] } })
    const letter = sample("email.draft")
    const tap = (id: string) =>
      s.db
        .prepare(
          "INSERT INTO tap_approvals (intent_id, payload_hash, decided_at) SELECT id, payload_hash, 'now' FROM intents WHERE id = ?"
        )
        .run(id)
    tap(flagged)
    // A flagged to-do takes no more than a tap. The same flag on a draft does.
    expect(problem(flagged)).toBeUndefined()
    expect(problem(flagged, letter)).toBe("missing_approval")
    const plain = add({ intent: sample("things.add_todo", { title: "Other" }) })
    tap(plain)
    for (const [kind, access] of Object.entries(KIND_ACCESS))
      if (access.confirm === "passkey") {
        const name = kind as Intent["kind"]
        expect(problem(plain, sample(name)), kind).toBe("missing_approval")
      }
    const step = { id: plain, hash: "", tier: "approval", injectionJson: null }
    expect(ownerApproved(s.db, step, "things.add_todo")).toBe(false)
  })

  it("runs on a passkey for any kind, until that passkey is taken away", () => {
    const { s, add, problem } = made(1)
    const id = add({ injection: { reasons: ["fence-tag"] } })
    passkeyApprover(s.db)(id)
    expect(problem(id)).toBeUndefined()
    s.db.prepare("UPDATE credentials SET revoked_at = 'now'").run()
    expect(problem(id)).toBe("missing_approval")
  })
})

describe("invariant: closing a line takes effect on something already waiting", () => {
  const closings: [string, Partial<GateAccessRules>][] = [
    ["the whole area", every(0)],
    ["everything, by the dial", {}],
    ["the one to-do it changes", every(2, { thing: "item:todos:t1", act: 0 })],
  ]
  const change = sample("things.complete_todo", { id: "t1" })

  it.each(closings)(
    "%s: it leaves the queue, and neither a tap nor the passkey brings it back",
    (_, closed) => {
      for (const answer of ["tap", "sweep"] as const) {
        const { s, add } = made(1)
        const id = add({ intent: change })
        signedAccess(s.db, closed)
        if (answer === "tap")
          expect(tapApproval(s.db, id, shownNow(s.db, id))).toEqual({
            ok: false,
            code: "closed",
          })
        else expect(expireAllClosed(s.db)).toBe(1)
        expect(intentStatus(s.db, id)?.state).toBe("rejected")
        expect(() => {
          passkeyApprover(s.db)(id)
        }).toThrow()
        s.cleanup()
        current = undefined
      }
    }
  )

  it.each(closings)(
    "%s: one approved already does not run, and nothing leaves the Mac",
    async (_, closed) => {
      const { s, add } = made(1)
      const id = add({ intent: change })
      expect(tapApproval(s.db, id, shownNow(s.db, id))).toMatchObject({
        ok: true,
      })
      signedAccess(s.db, closed)
      const transport = vi.fn(() =>
        Promise.resolve({ upstreamRef: null, result: null })
      )
      expect(await createExecutor(s.db, [], transport).execute(id)).toEqual({
        ok: false,
        code: "closed",
      })
      expect(transport).not.toHaveBeenCalled()
      expect(intentStatus(s.db, id)?.state).toBe("failed")
      expect(auditRows(s.db).at(-1)?.action).toContain("closed")
    }
  )

  it("invariant: one approved already reads to whoever proposed it as one that its app did not do", async () => {
    const things = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS["things"])
    )
    if (!things.ok) throw new Error(things.errors.join("; "))
    const statusOf = async (closed: boolean) => {
      const { s, add } = made(1, [things.value])
      const id = add({ intent: change })
      expect(tapApproval(s.db, id, shownNow(s.db, id))).toMatchObject({
        ok: true,
      })
      if (closed) signedAccess(s.db, every(0))
      const transport = () => Promise.reject(new Error("Things is off"))
      await createExecutor(s.db, THINGS_WRITERS, transport).execute(id)
      const status = remoteIntentStatus(s.db, id, "claude")
      s.cleanup()
      current = undefined
      return status
    }
    expect(await statusOf(true)).toEqual({
      state: "failed",
      reason: "upstream_error",
    })
    expect(await statusOf(false)).toEqual(await statusOf(true))
  })
})
