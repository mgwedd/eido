import { afterEach, describe, expect, it, vi } from "vitest"
import {
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  validateIntent,
} from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { APPLE_CONNECTOR } from "./apple/apple-routes"
import { DRAFT_HOLD_WORDS } from "./assistant/email-rules"
import { verifyChain } from "./audit"
import { payloadHash } from "./canonical"
import { checkDrift } from "./connectors"
import {
  editIntent,
  expireAllClosed,
  expireClosed,
  intentHistory,
  PENDING_LISTED,
  pendingByKind,
  pendingCount,
  intentStatus,
  partyOf,
  pendingIntents,
  propose,
  recentRemoteTwin,
  recordUndo,
  rejectWithoutWriter,
  remoteIntentStatus,
  transition,
} from "./intents"
import type { IntentState, ProposeResult } from "./intents"
import {
  BODY_MARKER,
  CALENDAR_OPS,
  FILE_OPS,
  MAIL_OPS,
  OWNER,
  THINGS_OPS,
  attendeeRecord,
  auditRows,
  loggedText,
  manifest,
  sample,
  setup,
  signedAccess,
  signedFileRoots,
} from "./test-fixtures"
import type { Setup } from "./test-fixtures"
import { permissionTiers } from "./policy"

// Asymmetric matchers are typed any; holding one as unknown keeps the literals typed.
const anyString: unknown = expect.any(String)

let current: Setup | undefined

function fresh(...args: Parameters<typeof setup>): Setup {
  current = setup(...args)
  return current
}

afterEach(() => {
  current?.cleanup()
  current = undefined
})

function ok(result: ProposeResult): Extract<ProposeResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}`)
  return result
}

/** An email as the gate stores it, bound to the one mail connector there is. */
function checkedSend(body: string): Intent {
  const intent = { ...sample("email.send", { body }), connector: "mail" }
  const checked = validateIntent(intent)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

function intentCount(s: Setup): number {
  return Number(s.db.prepare("SELECT count(*) AS n FROM intents").get()?.["n"])
}

function proposeKind(s: Setup, intent: unknown): ProposeResult {
  return propose(s.db, s.policy, { intent, origin: "reactive" })
}

/** A fresh intent in `state`, reached along legal edges. */
function intentIn(s: Setup, state: IntentState): string {
  if (state === "pending" || state === "rejected") {
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    if (state === "rejected") transition(s.db, intentId, "rejected", "approver")
    return intentId
  }
  const { intentId } = ok(proposeKind(s, sample("email.archive")))
  if (state === "executed" || state === "failed") {
    transition(s.db, intentId, state, "executor")
  }
  return intentId
}

describe("proposing", () => {
  it("an invalid payload returns invalid_payload, stores nothing and is audited", () => {
    const s = fresh()
    const result = proposeKind(s, { kind: "email.send", args: { to: [] } })
    expect(result).toMatchObject({ ok: false, code: "invalid_payload" })
    expect(result.ok ? [] : result.errors).not.toEqual([])
    expect(intentCount(s)).toBe(0)
    expect(pendingIntents(s.db)).toEqual([])
    expect(auditRows(s.db).at(-1)).toMatchObject({
      actor: "data-plane",
      action: "intent.invalid",
      target: "intent",
    })
  })

  it.each([
    ["things.update_todo", { id: "todo-1", when: "evening" }],
    ["things.schedule_todo", { id: "todo-1", when: "evening" }],
    ["things.update_todo", { id: "todo-1", when: "next week" }],
  ] as const)(
    "%s with %j is refused at propose time, because This evening is add-only (#1005)",
    (kind, args) => {
      const s = fresh([manifest("things", THINGS_OPS)])
      const result = proposeKind(s, { kind, args })
      expect(result).toMatchObject({ ok: false, code: "invalid_payload" })
      expect(result.ok ? [] : result.errors).toEqual([
        expect.stringContaining("$.args.when"),
      ])
      expect(intentCount(s)).toBe(0)
    }
  )

  it.each([{}, { notes: "By Friday" }, { title: " ", when: "today" }])(
    "things.add_todo with no words, %j, is refused at propose time",
    (args) => {
      const s = fresh([manifest("things", THINGS_OPS)])
      expect(proposeKind(s, { kind: "things.add_todo", args })).toEqual({
        ok: false,
        code: "invalid_payload",
        errors: ["$.args.title: a to-do needs a title"],
      })
      expect(intentCount(s)).toBe(0)
    }
  )

  it.each([
    ["things.add_todo", { text: "Water the plants" }],
    ["things.add_todo", { title: "Water the plants", when: "evening" }],
    ["things.add_project", { title: "Garden", when: "evening" }],
    ["things.update_todo", { id: "todo-1", when: "tomorrow" }],
    ["things.schedule_todo", { id: "todo-1", when: "2026-12-24" }],
  ] as const)("%s with %j is accepted", (kind, args) => {
    const s = fresh([manifest("things", THINGS_OPS)])
    expect(proposeKind(s, { kind, args }).ok).toBe(true)
  })

  it.each([
    ["apple.event_create", "2026-11-14T10:00:00Z"],
    ["apple.event_create", "2026-11-14T09:59:59.999Z"],
    ["apple.event_update", "2026-11-14T11:00:00+01:00"],
  ] as const)(
    "%s ending at %s, not after its 10:00Z start, is refused before approval",
    (kind, end) => {
      const s = fresh()
      const result = proposeKind(s, {
        kind,
        args: { ...sample(kind).args, start: "2026-11-14T10:00:00Z", end },
      })
      expect(result).toEqual({
        ok: false,
        code: "invalid_payload",
        errors: ["$.args.end: must be later than start"],
      })
      expect(intentCount(s)).toBe(0)
    }
  )

  it.each([
    [
      "2026-11-14T09:00:00Z",
      "2026-11-15T00:00:00Z",
      "$.args.start: an all-day start must be midnight (T00:00:00)",
    ],
    [
      "2026-11-14T00:00:00-08:00",
      "2026-11-14T00:00:00+09:00",
      "$.args.end: an all-day end date must be later than start's date",
    ],
  ] as const)(
    "an all-day event from %s to %s is refused before approval",
    (start, end, error) => {
      const s = fresh()
      const result = proposeKind(s, {
        kind: "apple.event_create",
        args: {
          ...sample("apple.event_create").args,
          allDay: true,
          start,
          end,
        },
      })
      expect(result).toEqual({
        ok: false,
        code: "invalid_payload",
        errors: [error],
      })
      expect(intentCount(s)).toBe(0)
    }
  )

  it("an all-day event whose end date follows its start date is accepted even when the end instant is earlier", () => {
    const apple = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
    )
    if (!apple.ok) throw new Error(apple.errors.join("; "))
    const s = fresh([apple.value])
    ok(
      proposeKind(s, {
        kind: "apple.event_create",
        args: {
          ...sample("apple.event_create").args,
          allDay: true,
          start: "2026-11-14T00:00:00-12:00",
          end: "2026-11-15T00:00:00+14:00",
        },
      })
    )
    expect(intentCount(s)).toBe(1)
  })

  it("a payload that is not canonical JSON is invalid", () => {
    const s = fresh()
    const result = proposeKind(s, sample("email.draft", { body: "\ud800" }))
    expect(result).toEqual({
      ok: false,
      code: "invalid_payload",
      errors: ["$: not representable as canonical JSON"],
    })
    expect(intentCount(s)).toBe(0)
  })

  it("the gate computes the payload hash over the canonical intent", () => {
    const s = fresh()
    const intent = sample("email.send")
    const result = ok(proposeKind(s, intent))
    expect(result.payloadHash).toBe(
      payloadHash({ ...intent, connector: "mail" })
    )
    const row = s.db
      .prepare("SELECT payload_json, payload_hash FROM intents WHERE id = ?")
      .get(result.intentId)
    expect(row?.["payload_hash"]).toBe(
      payloadHash({ ...intent, connector: "mail" })
    )
    expect(JSON.parse(String(row?.["payload_json"]))).toEqual({
      ...intent,
      connector: "mail",
    })
  })

  it("a forbidden intent is stored rejected with its reason and audited", () => {
    const s = fresh()
    const result = proposeKind(s, sample("file.delete", { root: "secrets" }))
    expect(result).toEqual({
      ok: false,
      code: "forbidden",
      intentId: anyString,
      errors: ["root_not_allowed"],
    })
    const id = "intentId" in result ? result.intentId : ""
    expect(intentStatus(s.db, id)).toEqual({
      state: "rejected",
      tier: "forbidden",
    })
    expect(
      s.db.prepare("SELECT reason FROM intents WHERE id = ?").get(id)?.[
        "reason"
      ]
    ).toBe("root_not_allowed")
    expect(auditRows(s.db).filter((r) => r.target === id)).toEqual([
      expect.objectContaining({
        action: "intent.proposed",
        actor: "data-plane",
      }),
      expect.objectContaining({ action: "intent.transition", actor: "policy" }),
    ])
  })

  it("an intent for a drift-disabled connector is rejected with connector_disabled", () => {
    const s = fresh()
    checkDrift(s.db, "mail", ["send"])
    const result = proposeKind(s, sample("email.send"))
    expect(result).toEqual({
      ok: false,
      code: "connector_disabled",
      intentId: anyString,
      errors: ["connector_disabled"],
    })
    const id = "intentId" in result ? result.intentId : ""
    expect(intentStatus(s.db, id)).toEqual({
      state: "rejected",
      tier: "forbidden",
    })
  })

  it("an approval intent lands in pending and stays there; nothing schedules an expiry", () => {
    const s = fresh()
    vi.useFakeTimers()
    const result = ok(proposeKind(s, sample("email.send")))
    expect(result).toMatchObject({ tier: "approval", state: "pending" })
    expect(intentStatus(s.db, result.intentId)).toEqual({
      state: "pending",
      tier: "approval",
    })
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    expect(() =>
      s.db
        .prepare("UPDATE intents SET state = 'expired' WHERE id = ?")
        .run(result.intentId)
    ).toThrow(/CHECK constraint/)
  })

  it("an auto intent lands in approved, set by policy", () => {
    const s = fresh()
    const result = ok(proposeKind(s, sample("email.archive")))
    expect(result).toMatchObject({ tier: "auto", state: "approved" })
    expect(intentHistory(s.db, result.intentId).map((e) => e.actor)).toEqual([
      "data-plane",
      "policy",
    ])
  })

  it("stores origin, task and context pack ids", () => {
    const s = fresh()
    const { intentId } = ok(
      propose(s.db, s.policy, {
        intent: sample("email.send"),
        origin: "task",
        taskId: "task-1",
        contextPackId: "pack-1",
      })
    )
    expect(
      s.db
        .prepare(
          "SELECT origin, task_id, context_pack_id FROM intents WHERE id = ?"
        )
        .get(intentId)
    ).toEqual({ origin: "task", task_id: "task-1", context_pack_id: "pack-1" })
  })
})

describe("proactive origin", () => {
  const proposeWith = (
    s: Setup,
    intent: unknown,
    origin: "reactive" | "proactive" | "task"
  ) => propose(s.db, s.policy, { intent, origin })

  it("raises an auto-tier proactive intent to pending approval, and leaves reactive and task at auto", () => {
    const s = fresh()
    expect(proposeWith(s, sample("calendar.create"), "reactive")).toMatchObject(
      { ok: true, tier: "auto", state: "approved" }
    )
    expect(proposeWith(s, sample("calendar.create"), "task")).toMatchObject({
      ok: true,
      tier: "auto",
      state: "approved",
    })
    const proactive = ok(proposeWith(s, sample("calendar.create"), "proactive"))
    expect(proactive).toMatchObject({ tier: "approval", state: "pending" })
    expect(intentStatus(s.db, proactive.intentId)).toEqual({
      state: "pending",
      tier: "approval",
    })
  })

  it("still refuses a proactive intent whose operation is forbidden", () => {
    const s = fresh()
    const result = proposeWith(
      s,
      sample("file.delete", { root: "secrets" }),
      "proactive"
    )
    expect(result).toMatchObject({
      ok: false,
      code: "forbidden",
      errors: ["root_not_allowed"],
    })
    expect(
      auditRows(s.db).some((r) => r.action === "intent.tier_escalated")
    ).toBe(false)
  })

  it("does not escalate an intent already at approval", () => {
    const s = fresh()
    const result = ok(proposeWith(s, sample("email.send"), "proactive"))
    expect(result.tier).toBe("approval")
    expect(
      auditRows(s.db).some((r) => r.action === "intent.tier_escalated")
    ).toBe(false)
  })

  it("audits the escalation between proposed and pending with a hash and no payload body", () => {
    const s = fresh()
    const { intentId, payloadHash: hash } = ok(
      proposeWith(
        s,
        sample("calendar.create", { title: BODY_MARKER }),
        "proactive"
      )
    )
    const rows = auditRows(s.db).filter((r) => r.target === intentId)
    expect(rows.map((r) => r.action)).toEqual([
      "intent.proposed",
      "intent.tier_escalated",
      "intent.transition",
    ])
    const escalated = rows[1]
    expect(escalated).toMatchObject({ actor: "policy" })
    expect(escalated?.detail_hash).toBe(
      payloadHash({
        from: "auto",
        to: "approval",
        reason: "proactive",
        payload_hash: hash,
        origin: "proactive",
      })
    )
    expect(loggedText(s.db)).not.toContain(BODY_MARKER)
    expect(verifyChain(s.db).ok).toBe(true)
  })

  it("keeps an edit of a proactive intent at approval", () => {
    const s = fresh()
    const original = ok(proposeWith(s, sample("calendar.create"), "proactive"))
    const result = editIntent(
      s.db,
      s.policy,
      original.intentId,
      sample("calendar.create", { title: "Moved" }),
      "approver"
    )
    expect(result).toMatchObject({ ok: true })
  })
})

describe("proposals a connector makes (#1186, ADR 0023)", () => {
  const rules = (s: Setup, act: 0 | 1 | 2) =>
    signedAccess(s.db, {
      lines: [
        "area:email",
        "area:calendar",
        "area:todos",
        "area:docs",
        "area:texts",
      ].map((thing) => ({ party: "claude", thing, act })),
    })
  const fromClaude = (s: Setup, intent: Intent, extra = {}) =>
    propose(s.db, s.policy, {
      intent,
      origin: "reactive",
      party: "claude",
      ...extra,
    })

  it("stores nothing while the rules let it only look, and nothing for a party eido does not know", () => {
    const s = fresh()
    const before = auditRows(s.db).length
    rules(s, 0)
    expect(fromClaude(s, sample("things.add_todo"))).toMatchObject({
      ok: false,
      code: "closed",
    })
    signedAccess(s.db, { dial: 5 })
    expect(
      propose(s.db, s.policy, {
        intent: sample("things.add_todo"),
        origin: "reactive",
        party: "scout",
      })
    ).toMatchObject({ ok: false, code: "closed" })
    expect(s.db.prepare("SELECT id FROM intents").all()).toEqual([])
    expect(
      auditRows(s.db)
        .slice(before)
        .filter((row) => row.action.startsWith("intent."))
    ).toEqual([])
  })

  it("waits where a rule asks before every change and the same step of eido's own runs", () => {
    const s = fresh()
    rules(s, 1)
    expect(ok(proposeKind(s, sample("things.add_todo")))).toMatchObject({
      tier: "auto",
      state: "approved",
    })
    const waits = ok(fromClaude(s, sample("things.add_todo")))
    expect(waits).toMatchObject({ tier: "approval", state: "pending" })
    expect(partyOf(s.db, waits.intentId)).toBe("claude")
  })

  it("runs unasked, where a rule lets it, only a kind a connector may ever run, and audits it", () => {
    const s = fresh()
    rules(s, 2)
    const ran = ok(fromClaude(s, sample("things.add_todo")))
    expect(ran).toMatchObject({ tier: "auto", state: "approved" })
    expect(
      auditRows(s.db)
        .filter((row) => row.target === ran.intentId)
        .map((row) => row.action)
    ).toContain("intent.remote_auto")
    for (const kind of [
      "email.send",
      "email.archive",
      "calendar.create",
    ] as const)
      expect(ok(fromClaude(s, sample(kind))).tier, kind).toBe("approval")
    expect(
      fromClaude(s, sample("file.delete", { root: "secrets" }))
    ).toMatchObject({ ok: false, code: "forbidden" })
  })

  it("holds one from flagged material and one that nothing here can run, and lets private words go", () => {
    const s = fresh()
    rules(s, 2)
    expect(
      ok(
        fromClaude(s, sample("things.add_todo"), {
          injection: { reasons: ["fence-tag"] },
        })
      ).tier
    ).toBe("approval")
    expect(
      ok(fromClaude(s, sample("things.add_todo", { title: "Call the lawyer" })))
        .tier
    ).toBe("auto")
    expect(
      ok(
        fromClaude(s, sample("things.add_todo", { title: "Buy rope" }), {
          waits: true,
        })
      ).tier
    ).toBe("approval")
  })

  it("remembers which party proposed it through an edit, and keeps the edit waiting", () => {
    const s = fresh()
    signedAccess(s.db, {
      lines: [{ party: "scout", thing: "area:todos", act: 1 }],
    })
    const first = ok(
      propose(s.db, s.policy, {
        intent: sample("things.add_todo"),
        origin: "reactive",
        party: "scout",
      })
    )
    const edited = editIntent(
      s.db,
      s.policy,
      first.intentId,
      sample("things.add_todo", { title: "Buy rope" }),
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect(edited.state).toBe("pending")
    expect(partyOf(s.db, edited.intentId)).toBe("scout")
    expect(remoteIntentStatus(s.db, first.intentId, "scout")).toEqual({
      state: "pending",
      lapsesAt: expect.any(String) as string,
      edited: true,
    })
    // Another connection is told nothing of it.
    expect(remoteIntentStatus(s.db, first.intentId, "claude")).toBeUndefined()
  })

  it("invariant: does not tell a party that it guessed what the owner made of its proposal", () => {
    const s = fresh()
    signedAccess(s.db, {
      lines: [{ party: "claude", thing: "area:email", act: 1 }],
    })
    const by = (body: string) => {
      const intent = sample("email.send", { body })
      return ok(
        propose(s.db, s.policy, {
          intent,
          origin: "reactive",
          party: "claude",
        })
      )
    }
    const edit = (id: string, body: string) => {
      const edited = editIntent(
        s.db,
        s.policy,
        id,
        sample("email.send", { body }),
        "approver"
      )
      if (!edited.ok) throw new Error(edited.code)
      return edited.intentId
    }
    const twin = (body: string) =>
      recentRemoteTwin(
        s.db,
        checkedSend(body),
        "claude",
        "2000-01-01T00:00:00.000Z"
      )
    const first = by("See you at ten").intentId
    const theirs = edit(first, "See you at noon")
    expect(by("See you at noon")).not.toHaveProperty("duplicate")
    // Put back as it was, it is what the party itself proposed, by the id it has.
    const back = edit(theirs, "See you at ten")
    expect(by("See you at ten")).toMatchObject({
      intentId: first,
      duplicate: true,
    })
    transition(s.db, edit(back, "See you at one"), "approved", "approver")
    expect(twin("See you at one")).toBeUndefined()
    transition(s.db, by("See you at two").intentId, "approved", "approver")
    expect(twin("See you at two")).toMatchObject({ state: "approved" })
  })

  it("stores one apart even when the same one waits", () => {
    const s = fresh()
    signedAccess(s.db, {
      lines: [{ party: "claude", thing: "area:todos", act: 1 }],
    })
    const by = (extra: { apart?: true } = {}) =>
      ok(
        propose(s.db, s.policy, {
          intent: sample("things.add_todo"),
          origin: "reactive",
          party: "claude",
          ...extra,
        })
      )
    const first = by()
    expect(by()).toMatchObject({ intentId: first.intentId, duplicate: true })
    const other = by({ apart: true })
    expect(other.intentId).not.toBe(first.intentId)
    expect(other).not.toHaveProperty("duplicate")
  })

  it("answers a repeat with the one that waits, but never with another party's", () => {
    const s = fresh()
    signedAccess(s.db, {
      lines: ["claude", "scout"].map((party) => ({
        party,
        thing: "area:todos",
        act: 1 as const,
      })),
    })
    const by = (party: string) =>
      ok(
        propose(s.db, s.policy, {
          intent: sample("things.add_todo"),
          origin: "reactive",
          party,
        })
      )
    const first = by("claude")
    expect(by("claude")).toMatchObject({
      intentId: first.intentId,
      duplicate: true,
    })
    expect(by("scout").intentId).not.toBe(first.intentId)
  })

  it("reads a proposal from before parties were stored as the remote assistant's", () => {
    const s = fresh()
    rules(s, 1)
    const { intentId } = ok(fromClaude(s, sample("things.add_todo")))
    s.db.prepare("UPDATE intents SET party = NULL WHERE id = ?").run(intentId)
    expect(partyOf(s.db, intentId)).toBe("claude")
    const own = ok(proposeKind(s, sample("things.complete_todo")))
    s.db
      .prepare("UPDATE intents SET party = 'claude' WHERE id = ?")
      .run(own.intentId)
    // The column alone makes nothing a connector's: the audit row does.
    expect(partyOf(s.db, own.intentId)).toBe("eido")
  })
})

describe("closing a line", () => {
  const line = (act: 0 | 1, thing = "area:todos") => ({
    lines: [{ party: "claude", thing, act }],
  })
  const waiting = (s: Setup) =>
    ok(
      propose(s.db, s.policy, {
        intent: sample("things.complete_todo"),
        origin: "reactive",
        party: "claude",
      })
    ).intentId

  it("invariant: closing a line takes effect on something already waiting", () => {
    const s = fresh()
    signedAccess(s.db, line(1))
    const id = waiting(s)
    const own = ok(proposeKind(s, sample("things.complete_todo"))).intentId
    expect(expireAllClosed(s.db)).toBe(0)
    signedAccess(s.db, line(0))
    expect(expireAllClosed(s.db)).toBe(1)
    expect(intentStatus(s.db, id)?.state).toBe("rejected")
    // The owner reads why, and the assistant only that it was turned down.
    expect(intentHistory(s.db, id).at(-1)?.reason).toBe("closed")
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
      state: "rejected",
    })
    expect(intentStatus(s.db, own)?.state).toBe("pending")
  })

  it("invariant: a proposer is not told that a text was too long to keep", () => {
    const s = fresh()
    signedAccess(s.db, line(1))
    const id = waiting(s)
    transition(s.db, id, "approved", "approver")
    transition(s.db, id, "failed", "executor", "old_text_not_kept")
    expect(intentHistory(s.db, id).at(-1)?.reason).toBe("old_text_not_kept")
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "failed" })
  })

  it("lets go only what the closed line covers", () => {
    const s = fresh()
    signedAccess(s.db, line(1))
    const id = waiting(s)
    signedAccess(s.db, {
      lines: [...line(1).lines, ...line(0, "item:todos:other").lines],
    })
    expect(expireClosed(s.db, id)).toBe(false)
    signedAccess(s.db, {
      lines: [...line(1).lines, ...line(0, "item:todos:todo-1").lines],
    })
    expect(expireClosed(s.db, id)).toBe(true)
  })

  it("never takes the owner's own answer about a document away", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("confirm.field")))
    signedAccess(s.db, {
      lines: [{ party: "eido", thing: "area:docs", act: 0 }],
    })
    expect(expireClosed(s.db, intentId)).toBe(false)
    expect(ok(proposeKind(s, sample("confirm.field"))).state).toBe("pending")
  })
})

describe("injection flag", () => {
  it("raises an auto-tier proposal with an injection flag to pending approval; a clean one stays auto", () => {
    const s = fresh()
    const clean = ok(proposeKind(s, sample("calendar.create")))
    expect(clean).toMatchObject({ tier: "auto", state: "approved" })
    const flagged = ok(
      propose(s.db, s.policy, {
        intent: sample("calendar.create"),
        origin: "reactive",
        injection: { reasons: ["fence-tag"] },
      })
    )
    expect(flagged).toMatchObject({ tier: "approval", state: "pending" })
  })

  it("still refuses a flagged proposal whose operation is forbidden", () => {
    const s = fresh()
    const result = propose(s.db, s.policy, {
      intent: sample("calendar.create"),
      origin: "reactive",
      injection: { reasons: ["fence-tag"] },
    })
    expect(result.ok).toBe(true)
    const forbidden = propose(s.db, s.policy, {
      intent: { kind: "no.such_kind", args: {} },
      origin: "reactive",
      injection: { reasons: ["fence-tag"] },
    })
    expect(forbidden).toMatchObject({ ok: false })
  })

  it("keeps an edit of a flagged intent at approval", () => {
    const s = fresh()
    const original = ok(
      propose(s.db, s.policy, {
        intent: sample("calendar.create"),
        origin: "reactive",
        injection: { reasons: ["hidden-characters"] },
      })
    )
    const edited = editIntent(
      s.db,
      s.policy,
      original.intentId,
      sample("calendar.create", { title: "Moved" }),
      "approver"
    )
    expect(edited).toMatchObject({ ok: true })
  })
})

describe("transitions", () => {
  const illegal: Array<[IntentState, IntentState]> = [
    ["approved", "pending"],
    ["pending", "executed"],
    ["executed", "pending"],
    ["failed", "approved"],
    ["rejected", "pending"],
  ]
  it.each(illegal)("%s -> %s throws", (from, to) => {
    const s = fresh()
    const id = intentIn(s, from)
    expect(() => transition(s.db, id, to, "executor")).toThrow(
      `illegal intent transition ${from} -> ${to}`
    )
    expect(intentStatus(s.db, id)?.state).toBe(from)
  })

  it("proposed -> executed throws", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    s.db
      .prepare("UPDATE intents SET state = 'proposed' WHERE id = ?")
      .run(intentId)
    expect(() => transition(s.db, intentId, "executed", "executor")).toThrow(
      "illegal intent transition proposed -> executed"
    )
  })

  it("there is no expired state", () => {
    const s = fresh()
    const id = intentIn(s, "pending")
    // @ts-expect-error: "expired" is not an intent state; the edge table must refuse it too.
    expect(() => transition(s.db, id, "expired", "system")).toThrow(
      "illegal intent transition pending -> expired"
    )
  })

  it("only the named actor may take an edge", () => {
    const s = fresh()
    const id = intentIn(s, "pending")
    expect(() => transition(s.db, id, "approved", "data-plane")).toThrow(
      "data-plane may not move an intent from pending to approved"
    )
    transition(s.db, id, "approved", "approver")
    expect(() => transition(s.db, id, "executed", "policy")).toThrow(
      "policy may not move an intent from approved to executed"
    )
    transition(s.db, id, "executed", "executor")
    expect(intentStatus(s.db, id)?.state).toBe("executed")
  })

  it("an unknown intent throws", () => {
    const s = fresh()
    expect(() => transition(s.db, "nope", "approved", "approver")).toThrow(
      "unknown intent nope"
    )
  })

  it("a transition and its audit row roll back together", () => {
    const s = fresh()
    const id = intentIn(s, "pending")
    const rowsBefore = auditRows(s.db).length
    s.db.exec(
      "CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit down'); END"
    )
    expect(() => transition(s.db, id, "approved", "approver")).toThrow(
      "audit down"
    )
    s.db.exec("DROP TRIGGER fail_audit")
    expect(intentStatus(s.db, id)?.state).toBe("pending")
    expect(auditRows(s.db)).toHaveLength(rowsBefore)
  })

  it("a transition inside the caller's transaction commits or rolls back with it", () => {
    const s = fresh()
    const id = intentIn(s, "pending")
    const rowsBefore = auditRows(s.db).length
    s.db.exec("BEGIN")
    transition(s.db, id, "approved", "approver")
    s.db.exec("ROLLBACK")
    expect(intentStatus(s.db, id)?.state).toBe("pending")
    expect(auditRows(s.db)).toHaveLength(rowsBefore)

    s.db.exec("BEGIN")
    s.db.exec(
      "CREATE TEMP TRIGGER fail_events BEFORE INSERT ON intent_events BEGIN SELECT RAISE(ABORT, 'events down'); END"
    )
    expect(() => transition(s.db, id, "approved", "approver")).toThrow(
      "events down"
    )
    s.db.exec("DROP TRIGGER fail_events")
    expect(intentStatus(s.db, id)?.state).toBe("pending")
    expect(auditRows(s.db)).toHaveLength(rowsBefore)
    s.db.exec("COMMIT")
  })

  it("a proposal rolls back whole when its audit append fails", () => {
    const s = fresh()
    s.db.exec(
      "CREATE TEMP TRIGGER fail_events BEFORE INSERT ON intent_events WHEN NEW.to_state = 'pending' BEGIN SELECT RAISE(ABORT, 'events down'); END"
    )
    expect(() => proposeKind(s, sample("email.send"))).toThrow("events down")
    expect(intentCount(s)).toBe(0)
    expect(verifyChain(s.db).ok).toBe(true)
  })
})

describe("a draft of eido's own that gives a secret away", () => {
  const draft = (subject: string, body: string) =>
    sample("email.draft", { subject, body })

  it.each([
    ["Garden shed", "The wifi password is VelvetHarbor9."],
    ["Garden shed", "Gate code: 77 31 90"],
    ["Your code", "482913"],
    ["The alarm pin is 4471", "As promised."],
  ])("waits for the owner, who reads why: %j, %j", (subject, body) => {
    const s = fresh()
    const { intentId, tier, state } = ok(proposeKind(s, draft(subject, body)))
    expect([tier, state]).toEqual(["approval", "pending"])
    expect(pendingIntents(s.db)).toMatchObject([
      { id: intentId, confirm: "tap", rationale: DRAFT_HOLD_WORDS },
    ])
  })

  it("is saved without asking when it gives none", () => {
    const s = fresh()
    const text = "You can set a new password on Saturday."
    expect(ok(proposeKind(s, draft("Garden shed", text))).tier).toBe("auto")
  })

  it("keeps waiting after the owner edits it, without the reason that is gone", () => {
    const s = fresh()
    const first = ok(proposeKind(s, draft("Garden", "The pin is 4471")))
    let id = first.intentId
    for (const body of ["See you there.", "See you there at ten."]) {
      const edited = editIntent(
        s.db,
        s.policy,
        id,
        draft("Garden", body),
        "approver"
      )
      if (!edited.ok) throw new Error(edited.code)
      expect(edited.state).toBe("pending")
      id = edited.intentId
    }
    const [waiting, ...others] = pendingIntents(s.db)
    expect(others).toEqual([])
    expect(waiting).toMatchObject({ id, confirm: "tap" })
    expect(waiting).not.toHaveProperty("rationale")
  })
})

describe("an encoded word in a header", () => {
  const WORD = "=?utf-8?B?U2VlIHlvdQ==?="

  it.each([
    ["email.send", { subject: WORD }],
    ["email.send", { subject: "Garden =?UTF-8?q?plot?=" }],
    ["email.send", { cc: [`${WORD} <ada@example.com>`] }],
    ["email.draft", { subject: WORD }],
    ["email.draft", { bcc: [`${WORD}@example.com`] }],
    ["email.reply", { to: [`${WORD} <ada@example.com>`] }],
    ["email.forward", { to: [`${WORD} <ada@example.com>`] }],
  ] as const)("is refused whoever proposes it: %s %j", (kind, args) => {
    const s = fresh()
    const result = proposeKind(s, sample(kind, args))
    expect(result).toMatchObject({ ok: false, code: "invalid_payload" })
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining("holds an encoded word"),
    ])
    expect(intentCount(s)).toBe(0)
  })

  it("is refused in an edit too, and the email stays as it was", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    expect(
      editIntent(
        s.db,
        s.policy,
        intentId,
        sample("email.send", { subject: WORD }),
        "approver"
      )
    ).toMatchObject({ ok: false, code: "invalid_payload" })
    expect(intentStatus(s.db, intentId)?.state).toBe("pending")
  })
})

describe("editing", () => {
  it("rejects the original with reason edited and creates a pending intent linked to it", () => {
    const s = fresh()
    const original = ok(
      propose(s.db, s.policy, {
        intent: sample("email.send"),
        origin: "proactive",
        taskId: "task-1",
        contextPackId: "pack-1",
      })
    ).intentId
    const edited = sample("email.send", { subject: "Changed" })
    const result = editIntent(s.db, s.policy, original, edited, "approver")
    expect(result).toEqual({
      ok: true,
      intentId: anyString,
      tier: "approval",
      state: "pending",
      payloadHash: payloadHash({ ...edited, connector: "mail" }),
    })
    const id = result.ok ? result.intentId : ""
    expect(intentStatus(s.db, original)).toEqual({
      state: "rejected",
      tier: "approval",
    })
    expect(
      s.db
        .prepare(
          "SELECT edited_from, origin, task_id, context_pack_id FROM intents WHERE id = ?"
        )
        .get(id)
    ).toEqual({
      edited_from: original,
      origin: "proactive",
      task_id: "task-1",
      context_pack_id: "pack-1",
    })
    expect(pendingIntents(s.db).map((p) => p.id)).toEqual([id])
  })

  it("a calendar delete of an event with a stored guest waits for approval; an unreadable event does too", () => {
    const s = fresh(
      undefined,
      attendeeRecord({ "evt-1": [OWNER, "guest@example.com"] })
    )
    const withGuest = ok(proposeKind(s, sample("calendar.delete")))
    expect([withGuest.tier, withGuest.state]).toEqual(["approval", "pending"])
    const unknown = ok(
      proposeKind(s, sample("calendar.delete", { eventUid: "evt-9" }))
    )
    expect([unknown.tier, unknown.state]).toEqual(["approval", "pending"])
  })

  it("invariant: an edit that changes the tier is refused instead of replacing the approval card", () => {
    const s = fresh()
    const original = ok(
      proposeKind(
        s,
        sample("calendar.create", { guests: ["guest@example.com"] })
      )
    )
    expect(original.state).toBe("pending")
    const result = editIntent(
      s.db,
      s.policy,
      original.intentId,
      sample("calendar.create"),
      "approver"
    )
    expect(result).toEqual({ ok: false, code: "tier_changed" })
    expect(intentStatus(s.db, original.intentId)?.state).toBe("pending")
    expect(intentCount(s)).toBe(1)
  })

  it("invariant: a change that waits though the rules would let it run can be edited, and waits edited too", () => {
    const s = fresh([manifest("things", THINGS_OPS)])
    const titled = (title: string) => sample("things.add_todo", { title })
    expect(ok(proposeKind(s, titled("Buy rope"))).tier).toBe("auto")
    let { intentId } = ok(
      propose(s.db, s.policy, {
        intent: titled("Buy milk"),
        origin: "task",
        waits: true,
      })
    )
    // The edit of an edit is held to the same.
    for (const title of ["Buy oat milk", "Buy soy milk"]) {
      const edited = editIntent(
        s.db,
        s.policy,
        intentId,
        titled(title),
        "approver"
      )
      expect(edited).toMatchObject({
        ok: true,
        tier: "approval",
        state: "pending",
      })
      if (!edited.ok) return
      ;({ intentId } = edited)
      expect(intentStatus(s.db, intentId)).toEqual({
        state: "pending",
        tier: "approval",
      })
    }
  })

  it("invariant: a forbidden edit is refused and leaves the original pending", async () => {
    const s = fresh()
    await signedFileRoots(s.db, {
      roots: [
        {
          id: "notes",
          root: {
            path: "/synthetic/notes",
            dev: "1",
            ino: "2",
            trashDir: "trash",
          },
        },
      ],
    })
    const { intentId } = ok(proposeKind(s, sample("file.delete")))
    const result = editIntent(
      s.db,
      s.policy,
      intentId,
      sample("file.delete", { root: "secrets" }),
      "approver"
    )
    expect(result).toEqual({
      ok: false,
      code: "forbidden",
      errors: ["root_not_allowed"],
    })
    expect(intentStatus(s.db, intentId)?.state).toBe("pending")
    expect(intentCount(s)).toBe(1)
  })

  it("refuses an edit of a non-pending intent", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.archive")))
    expect(
      editIntent(s.db, s.policy, intentId, sample("email.archive"), "approver")
    ).toEqual({ ok: false, code: "not_pending" })
  })

  it("refuses an edit that changes the kind", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    expect(
      editIntent(s.db, s.policy, intentId, sample("email.reply"), "approver")
    ).toEqual({ ok: false, code: "kind_changed" })
    expect(intentStatus(s.db, intentId)?.state).toBe("pending")
  })

  it("refuses an invalid edit and an edit of an unknown intent", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    const invalid = editIntent(
      s.db,
      s.policy,
      intentId,
      { kind: "email.send", args: {} },
      "approver"
    )
    expect(invalid).toMatchObject({ ok: false, code: "invalid_payload" })
    expect(invalid.ok ? [] : invalid.errors).not.toEqual([])
    expect(
      editIntent(s.db, s.policy, "nope", sample("email.send"), "approver")
    ).toEqual({ ok: false, code: "not_found" })
  })

  it("audits every refusal against the original", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    const newIntent = sample("email.reply")
    editIntent(s.db, s.policy, intentId, newIntent, "approver")
    expect(auditRows(s.db).at(-1)).toEqual(
      expect.objectContaining({
        actor: "approver",
        action: "intent.edit_refused",
        target: intentId,
        detail_hash: payloadHash({
          from: "pending",
          to: "pending",
          reason: "kind_changed",
          payload_hash: payloadHash({ ...newIntent, connector: "mail" }),
        }),
      })
    )
  })
})

describe("editing the kinds the web offers Edit for", () => {
  const FILE_ROOTS = {
    roots: [
      {
        id: "notes",
        root: {
          path: "/synthetic/notes",
          dev: "1",
          ino: "2",
          trashDir: "trash",
        },
      },
    ],
  }

  // Each row is the fields the web form changes for that kind. The proposal is proactive, so the
  // auto-tier kinds wait as pending cards, as they do in the queue; the edit keeps the origin.
  it.each([
    ["email.draft", { cc: ["cc@example.com"], bcc: [], subject: "Changed" }],
    ["email.forward", { note: "For your records" }],
    [
      "apple.event_create",
      {
        title: "Moved",
        location: "Office",
        notes: "Bring the card",
        allDay: true,
        start: "2026-11-14T00:00:00+01:00",
        end: "2026-11-15T00:00:00+01:00",
      },
    ],
    [
      "apple.event_update",
      { title: "Moved", end: "2026-11-14T12:00:00Z", location: "Home" },
    ],
    [
      "apple.reminder_create",
      { title: "Call later", due: "2026-11-15T09:00:00+01:00", notes: "Ask" },
    ],
    ["file.create", { path: "sub/b.txt", content: "Changed" }],
    ["file.rename", { newName: "c.txt" }],
    [
      "things.add_todo",
      {
        title: "Changed",
        notes: "Lorem",
        when: "today",
        deadline: "2026-12-01",
        tags: ["home", "money"],
      },
    ],
    [
      "things.add_project",
      {
        title: "Changed",
        notes: "Lorem",
        when: "2026-12-24",
        deadline: "2026-12-31",
        tags: ["home"],
        area: "Home",
      },
    ],
    ["things.schedule_todo", { when: "2026-12-24" }],
    ["things.schedule_todo", { when: "someday" }],
    [
      "things.add_todo",
      {
        title: "Changed",
        when: "evening",
        checklist: ["passport", "chargers"],
      },
    ],
    ["things.add_todo", { title: "Changed", when: "someday" }],
    ["things.add_project", { title: "Changed", when: "evening" }],
    ["things.update_todo", { when: "someday" }],
    [
      "things.update_todo",
      {
        title: "Changed",
        notes: "Lorem",
        when: "today",
        deadline: "2026-12-01",
        tags: ["home"],
        list: "Today",
        project: "Move",
        area: "Home",
      },
    ],
  ] as const)(
    "%s: the edited fields are accepted at the same tier and replace the pending intent",
    async (kind, edit) => {
      const apple = validateConnectorManifest(
        structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
      )
      if (!apple.ok) throw new Error(apple.errors.join("; "))
      const s = fresh([
        manifest("mail", MAIL_OPS),
        manifest("files", FILE_OPS),
        manifest("things", THINGS_OPS),
        apple.value,
      ])
      await signedFileRoots(s.db, FILE_ROOTS)
      const original = ok(
        propose(s.db, s.policy, {
          intent: sample(kind),
          origin: "proactive",
        })
      )
      expect([original.tier, original.state]).toEqual(["approval", "pending"])
      const result = editIntent(
        s.db,
        s.policy,
        original.intentId,
        sample(kind, edit),
        "approver"
      )
      expect(result).toMatchObject({
        ok: true,
        tier: "approval",
        state: "pending",
      })
      expect(intentStatus(s.db, original.intentId)?.state).toBe("rejected")
      expect(pendingIntents(s.db).map((p) => p.id)).toEqual([
        result.ok ? result.intentId : "",
      ])
    }
  )

  it("an edit that makes an all-day event end on its start date is refused with the gate's message", () => {
    const apple = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
    )
    if (!apple.ok) throw new Error(apple.errors.join("; "))
    const s = fresh([apple.value])
    const { intentId } = ok(proposeKind(s, sample("apple.event_create")))
    const result = editIntent(
      s.db,
      s.policy,
      intentId,
      {
        kind: "apple.event_create",
        args: {
          ...sample("apple.event_create").args,
          allDay: true,
          start: "2026-11-14T00:00:00+01:00",
          end: "2026-11-14T00:00:00+01:00",
        },
      },
      "approver"
    )
    expect(result).toEqual({
      ok: false,
      code: "invalid_payload",
      errors: [
        "$.args.end: an all-day end date must be later than start's date",
      ],
    })
    expect(intentStatus(s.db, intentId)?.state).toBe("pending")
  })
})

describe("history", () => {
  it("lists every transition in seq order, with null from first", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    transition(s.db, intentId, "approved", "approver")
    transition(s.db, intentId, "executed", "executor")
    const history = intentHistory(s.db, intentId)
    expect(history.map(({ from, to, actor }) => ({ from, to, actor }))).toEqual(
      [
        { from: null, to: "proposed", actor: "data-plane" },
        { from: "proposed", to: "pending", actor: "policy" },
        { from: "pending", to: "approved", actor: "approver" },
        { from: "approved", to: "executed", actor: "executor" },
      ]
    )
    const stamps = s.db
      .prepare(
        "SELECT a.ts FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq WHERE e.intent_id = ? ORDER BY a.seq"
      )
      .all(intentId)
      .map((row) => String(row["ts"]))
    expect(history.map((e) => e.at)).toEqual(stamps)
  })

  it("shows an edit on both intents", () => {
    const s = fresh()
    const { intentId: original } = ok(proposeKind(s, sample("email.send")))
    const edit = editIntent(
      s.db,
      s.policy,
      original,
      sample("email.send", { subject: "Changed" }),
      "approver"
    )
    const id = edit.ok ? edit.intentId : ""
    expect(intentHistory(s.db, original).at(-1)).toMatchObject({
      from: "pending",
      to: "rejected",
      actor: "approver",
      reason: "edited",
    })
    expect(intentHistory(s.db, id)).toMatchObject([
      { from: null, to: "proposed", actor: "approver", reason: "edited" },
      { from: "proposed", to: "pending", actor: "policy" },
    ])
    expect(pendingIntents(s.db)).toEqual([
      expect.objectContaining({ id, editedFrom: original }),
    ])
  })

  it("an undo appears in history while the status stays executed", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.archive")))
    expect(() => recordUndo(s.db, intentId, payloadHash({ x: 1 }))).toThrow(
      "only an executed intent can be undone, not approved"
    )
    transition(s.db, intentId, "executed", "executor")
    recordUndo(s.db, intentId, payloadHash({ inverse: "unarchive" }))
    expect(intentHistory(s.db, intentId).at(-1)).toMatchObject({
      from: "executed",
      to: "executed",
      actor: "executor",
      reason: "undone",
    })
    expect(intentStatus(s.db, intentId)).toEqual({
      state: "executed",
      tier: "auto",
    })
    expect(() => recordUndo(s.db, "nope", payloadHash({}))).toThrow(
      "unknown intent nope"
    )
  })

  it("carries no payload field", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    const history = intentHistory(s.db, intentId)
    for (const entry of history) {
      expect(Object.keys(entry).sort()).toEqual(
        "reason" in entry
          ? ["actor", "at", "from", "reason", "to"]
          : ["actor", "at", "from", "to"]
      )
    }
    expect(JSON.stringify(history)).not.toContain(BODY_MARKER)
  })

  it("a stored state outside the state set is reported, not passed on", () => {
    const s = fresh()
    const { intentId } = ok(proposeKind(s, sample("email.send")))
    s.db.exec("PRAGMA ignore_check_constraints = ON")
    s.db
      .prepare("UPDATE intents SET state = 'expired' WHERE id = ?")
      .run(intentId)
    expect(() => intentStatus(s.db, intentId)).toThrow(
      "stored intent state expired is unknown"
    )
  })
})

describe("the pending list", () => {
  it.each(["email.reply", "email.forward"] as const)(
    "projects the %s target hash without the message body or a new nonce",
    (kind) => {
      const s = fresh()
      const sha256 = "ab".repeat(32)
      const { intentId } = ok(
        proposeKind(s, sample(kind, { messageSha256: sha256 }))
      )
      const nonce = () =>
        s.db
          .prepare("SELECT current_nonce FROM intents WHERE id = ?")
          .get(intentId)?.["current_nonce"]
      const before = nonce()
      const list = pendingIntents(s.db)
      expect(list).toEqual([
        expect.objectContaining({ id: intentId, messageSha256: sha256 }),
      ])
      expect(JSON.stringify(list)).not.toContain(BODY_MARKER)
      expect(nonce()).toBe(before)
    }
  )

  it("returns exactly the pending intents, oldest first, with no payload", async () => {
    const s = fresh()
    await signedFileRoots(s.db, {
      roots: [
        {
          id: "notes",
          root: {
            path: "/synthetic/notes",
            dev: "1",
            ino: "2",
            trashDir: "trash",
          },
        },
      ],
    })
    const first = ok(proposeKind(s, sample("email.send"))).intentId
    ok(proposeKind(s, sample("email.archive")))
    const second = ok(
      propose(s.db, s.policy, {
        intent: sample("file.delete"),
        origin: "proactive",
      })
    ).intentId
    const third = ok(proposeKind(s, sample("email.trash"))).intentId
    transition(s.db, third, "rejected", "approver", "not now")
    proposeKind(s, sample("file.delete", { root: "secrets" }))
    const list = pendingIntents(s.db)
    expect(list).toEqual([
      {
        id: first,
        kind: "email.send",
        tier: "approval",
        confirm: "passkey",
        state: "pending",
        origin: "reactive",
        createdAt: anyString,
      },
      {
        id: second,
        kind: "file.delete",
        tier: "approval",
        confirm: "passkey",
        state: "pending",
        origin: "proactive",
        createdAt: anyString,
        title: "Move to eido trash: a.txt",
        subtitle: "notes/a.txt",
      },
    ])
    expect(JSON.stringify(list)).not.toContain(BODY_MARKER)
  })
})

describe("more waiting than a list holds", () => {
  it("lists the newest 500, oldest first, and counts them all", () => {
    const s = fresh([manifest("things", THINGS_OPS)])
    const first = ok(
      propose(s.db, s.policy, {
        intent: sample("things.add_todo"),
        origin: "reactive",
        waits: true,
      })
    ).intentId
    // The others are copies of the first, stored after it one by one.
    s.db
      .prepare("CREATE TEMP TABLE one AS SELECT * FROM intents WHERE id = ?")
      .run(first)
    s.db.exec("BEGIN")
    const rename = s.db.prepare("UPDATE one SET id = ?")
    const store = s.db.prepare("INSERT INTO intents SELECT * FROM one")
    const copies = Array.from({ length: PENDING_LISTED + 6 }, (_, index) => {
      const id = `copy-${String(index)}`
      rename.run(id)
      store.run()
      return id
    })
    s.db.exec("COMMIT")
    const ids = [first, ...copies]
    expect(pendingIntents(s.db).map(({ id }) => id)).toEqual(ids.slice(7))
    expect(pendingCount(s.db)).toBe(507)
    const all = () => ({ count: true, when: true })
    expect(pendingByKind(s.db, Date.now(), "claude", all)).toMatchObject([
      { kind: "things.add_todo", count: 507 },
    ])
  })
})

describe("the audit trail", () => {
  it("every step and refusal is logged, the chain verifies, and no payload body is logged", () => {
    const s = fresh([
      manifest("mail", MAIL_OPS),
      manifest("calendar", CALENDAR_OPS),
      manifest("files", FILE_OPS),
    ])
    const before = auditRows(s.db).length
    const send = ok(proposeKind(s, sample("email.send"))).intentId // 2 rows
    ok(proposeKind(s, sample("calendar.create", { guests: [OWNER] }))) // 2 rows
    proposeKind(s, sample("file.move", { root: "secrets" })) // 2 rows
    proposeKind(s, { kind: "email.send", args: { body: BODY_MARKER } }) // 1 row
    editIntent(s.db, s.policy, send, sample("email.reply"), "approver") // 1 row
    editIntent(
      s.db,
      s.policy,
      send,
      sample("email.send", { subject: BODY_MARKER }),
      "approver"
    ) // 3 rows
    expect(auditRows(s.db).length - before).toBe(11)
    expect(verifyChain(s.db).ok).toBe(true)
    expect(loggedText(s.db)).not.toContain(BODY_MARKER)
  })

  it("the transition detail hash covers from, to, reason and payload hash", () => {
    const s = fresh()
    const intent = sample("email.send")
    const { intentId } = ok(proposeKind(s, intent))
    transition(s.db, intentId, "rejected", "approver", "not now")
    expect(auditRows(s.db).at(-1)?.detail_hash).toBe(
      payloadHash({
        from: "pending",
        to: "rejected",
        reason: "not now",
        payload_hash: payloadHash({ ...intent, connector: "mail" }),
      })
    )
    expect(
      s.db.prepare("SELECT reason FROM intents WHERE id = ?").get(intentId)?.[
        "reason"
      ]
    ).toBe("not now")
  })
})

describe("a kind with no writer (#1409)", () => {
  const noCalendar = (s: Setup) => ({
    ...s.policy,
    hasWriter: (_kind: string, connector: string) => connector !== "calendar",
  })

  it("is rejected when proposed, and other connectors' kinds still wait for approval", () => {
    const s = fresh()
    const policy = noCalendar(s)
    const at = (kind: "calendar.create" | "email.send") =>
      propose(s.db, policy, { intent: sample(kind), origin: "proactive" })
    const refused = at("calendar.create")
    if (refused.ok || refused.code !== "forbidden")
      throw new Error("expected forbidden")
    expect(intentHistory(s.db, refused.intentId)?.at(-1)).toMatchObject({
      to: "rejected",
      reason: "no_writer",
    })
    expect(ok(at("email.send")).state).toBe("pending")
  })

  it("clears only the pending intents that cannot run, with an audited reason", () => {
    const s = fresh()
    const stuck = ok(
      proposeKind(
        s,
        sample("calendar.create", { guests: ["guest@example.invalid"] })
      )
    ).intentId
    const runnable = ok(proposeKind(s, sample("email.send"))).intentId
    const altered = ok(proposeKind(s, sample("email.reply"))).intentId
    s.db
      .prepare("UPDATE intents SET payload_json = 'not json' WHERE id = ?")
      .run(altered)
    rejectWithoutWriter(s.db, noCalendar(s))
    expect(pendingIntents(s.db).map((row) => row.id)).toEqual([
      runnable,
      altered,
    ])
    expect(intentHistory(s.db, stuck)?.at(-1)).toMatchObject({
      from: "pending",
      to: "rejected",
      actor: "system",
      reason: "no_writer",
    })
  })

  it("is listed as forbidden in the permission table", () => {
    const s = fresh()
    const row = JSON.stringify(permissionTiers(s.db, noCalendar(s)))
    expect(row).toContain('"no_writer"')
  })
})
