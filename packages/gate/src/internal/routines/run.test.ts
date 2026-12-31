import {
  ACCESS_AREAS,
  BRIEF_ROUTINE,
  validateGateRoutineCheck,
} from "@eido/schemas"
import type {
  GateAccessRules,
  GateRoutine,
  GateRoutineCheckRequest,
  GateRoutineStep,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tapApproval } from "../approvals"
import { payloadHash } from "../canonical"
import { COPY_MARK } from "../control-db"
import { runProblem } from "../decisions/run"
import { lapsedIntents } from "../phone/lapsed"
import { settleRestored } from "../restored"
import {
  editIntent,
  expireAllLapsed,
  intentStatus,
  lastReason,
  pendingIntents,
  propose,
  renewable,
  renewIntent,
  transition,
} from "../intents"
import { auditRows, passkeyApprover, sample, shownNow } from "../test-fixtures"
import { storeNarrowing } from "../narrowing"
import { controlTransaction } from "../control-checkpoint"
import { routineOf, routineProposals } from "./record"
import {
  daily,
  GMAIL,
  mailFromRowan,
  monthly,
  refusedAs,
  rentEmail,
  rentNote,
  resultOf,
  routine,
  routineGate,
} from "./routine-gate.test-support"
import type { RoutineGate } from "./routine-gate.test-support"
import { routinesHash, routinesState } from "./table"

let gate: RoutineGate
let notified: number
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Date.parse("2027-01-20T14:00:00.000Z"),
  })
  gate = routineGate()
  notified = 0
  gate.state.notifyPending = () => {
    notified += 1
  }
})
afterEach(() => {
  gate.cleanup()
  vi.useRealTimers()
})

const at = (iso: string) => vi.setSystemTime(Date.parse(iso))
const FEB = "2027-02-01"
const MAR = "2027-03-01"
const mail = (n: number) => `mail:${String(n).padStart(64, "0")}`

function payloadOf(id: string): unknown {
  const json = gate.db
    .prepare("SELECT payload_json FROM intents WHERE id = ?")
    .get(id)?.["payload_json"]
  return JSON.parse(String(json))
}
const counted = (table: string) =>
  Number(gate.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"])

const TODO: GateRoutineStep = {
  do: "todo",
  title: "Pay the rent for {month}",
  dueInDays: 4,
}
const WRITE: GateRoutineStep = { do: "write", request: "a to-do for each mail" }

/** Rules that let eido do as much as any can, or as little. */
const eidoRules = (act: 0 | 1 | 2): GateAccessRules => ({
  edition: 1,
  dial: 5,
  groups: [],
  lines: ACCESS_AREAS.map((area) => ({
    party: "eido",
    thing: `area:${area}`,
    act,
  })),
})

describe("GET /routines on the data plane", () => {
  it("answers with the routines in force, paused ones too", async () => {
    await gate.save([rentNote({ on: false })])
    expect(await gate.ask("GET", "/routines")).toEqual({
      status: 200,
      body: {
        routines: [
          {
            routine: rentNote({ on: false }),
            since: "2027-01-20T14:00:00.000Z",
            endsSince: "2027-01-20T14:00:00.000Z",
          },
        ],
      },
    })
  })
})

describe("a step in the owner's words", () => {
  beforeEach(async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
  })

  it("becomes an email from the owner's account that waits for them", async () => {
    const reply = await gate.propose("rent-note", {
      slot: FEB,
      step: 0,
      sources: { documentIds: ["doc-1"] },
    })
    expect(reply.status).toBe(201)
    const result = resultOf(reply)
    expect(result).toMatchObject({ tier: "approval", state: "pending" })
    expect(payloadOf(result.id)).toEqual({
      kind: "email.send",
      connector: "gmail",
      from: "owner@example.com",
      args: {
        to: ["rowan@hill.example"],
        subject: "Rent for February 2027",
        body: "Hello Rowan,\n\nThe rent for February 2027 goes out on February 5, 2027.",
      },
    })
    expect(
      gate.db
        .prepare(
          "SELECT origin, task_id, document_ids_json FROM intents WHERE id = ?"
        )
        .get(result.id)
    ).toEqual({
      origin: "task",
      task_id: "rent-note",
      document_ids_json: '["doc-1"]',
    })
    expect(notified).toBe(1)
    expect(gate.ran).toEqual([])
    expect(auditRows(gate.db).at(-1)).toMatchObject({
      actor: "data-plane",
      action: "routine.proposed",
      target: result.id,
    })
  })

  it("becomes a to-do that runs as the owner's rules let eido add one", async () => {
    await gate.save([routine([TODO], { when: daily })])
    const { id, state } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    expect([state, gate.ran]).toEqual(["executed", [id]])
    expect(payloadOf(id)).toEqual({
      kind: "things.add_todo",
      args: { title: "Pay the rent for February 2027", deadline: "2027-02-05" },
    })
    expect(notified).toBe(0)

    gate.open(eidoRules(1))
    at("2027-02-02T14:00:00.000Z")
    const asked = resultOf(
      await gate.propose("rent-note", { slot: "2027-02-02", step: 0 })
    )
    expect(asked.state).toBe("pending")
    expect(gate.ran).toEqual([id])
  })

  it("fills in the owner's date and the bill's own for an event", async () => {
    await gate.save([
      routine([{ do: "todo", title: "{date}: due {due}" }], {
        when: { type: "bill", daysBefore: 3, time: "09:00" },
      }),
    ])
    const { id } = resultOf(
      await gate.propose("rent-note", {
        slot: "bill:7:2027-02-04",
        step: 0,
        date: "2027-02-02",
      })
    )
    expect(payloadOf(id)).toMatchObject({
      args: { title: "February 2, 2027: due February 4, 2027" },
    })
    // Not a date it is nowhere on earth.
    for (const date of ["2027-01-30", "2027-02-03"])
      expect(
        refusedAs(
          await gate.propose("rent-note", {
            slot: "bill:8:2027-02-04",
            step: 0,
            date,
          })
        )
      ).toEqual([400, "invalid_request"])
  })
})

describe("the key of a step", () => {
  it("is no key of core's, whichever comes first", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    const intents = (requestKey: string) =>
      gate.ask("POST", "/intents", {
        intent: sample("things.add_todo"),
        origin: "task",
        requestKey,
      })
    const call = payloadHash({ routineId: "rent-note", slot: FEB, step: 0 })
    const core = resultOf(await intents(call))
    const own = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    expect(own.id).not.toBe(core.id)
    at("2027-03-01T14:00:00.000Z")
    const next = resultOf(
      await gate.propose("rent-note", { slot: MAR, step: 0 })
    )
    const { key } = gate.db
      .prepare("SELECT key FROM request_keys WHERE intent_id = ?")
      .get(next.id) as { key: string }
    expect((await intents(key)).status).toBe(201)
    // Asked for again, each finds its own.
    expect(resultOf(await intents(call)).id).toBe(core.id)
    expect(
      resultOf(await gate.propose("rent-note", { slot: MAR, step: 0 })).id
    ).toBe(next.id)
  })
})

describe("a run that may have been made before a restore from a backup", () => {
  /** The database is put back now, from a backup that holds nothing of what waited. */
  const restore = () => {
    gate.db.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
    expect(settleRestored(gate.db)).toBe(0)
  }
  const stateOf = async (id: string, slot: string) =>
    resultOf(await gate.propose(id, { slot, step: 0 })).state

  it("waits when its date had come by then, however late it is asked for", async () => {
    await gate.save([
      routine([TODO], { id: "daily", when: daily }),
      routine([TODO], { id: "monthly" }),
    ])
    at("2027-02-01T14:00:00.000Z")
    restore()
    const check = async (slot: string) =>
      (
        await gate.ask("POST", "/routines/check", {
          routine: routine([TODO], { when: daily }),
          slot,
          step: 0,
        })
      ).body
    expect(await check(FEB)).toMatchObject({ outcome: "waits", confirm: "tap" })
    // It was the 2nd already where a day begins first.
    at("2027-02-02T14:00:00.000Z")
    expect(await stateOf("daily", "2027-02-02")).toBe("pending")
    at("2027-02-03T14:00:00.000Z")
    expect(await stateOf("daily", "2027-02-03")).toBe("executed")
    expect(await check("2027-02-03")).toMatchObject({ outcome: "runs" })
    at("2027-02-26T14:00:00.000Z")
    expect(await stateOf("monthly", FEB)).toBe("pending")
    at("2027-03-01T14:00:00.000Z")
    expect(await stateOf("monthly", MAR)).toBe("executed")
  })

  it("waits when its bill could start any routine by then, whatever this one says now", async () => {
    const when = { type: "bill", daysBefore: 3, time: "09:00" } as const
    await gate.save([routine([TODO], { when })])
    at("2027-02-01T14:00:00.000Z")
    restore()
    // It was the 2nd already where a day begins first, and 60 days later is the 3rd of April.
    at("2027-04-02T14:00:00.000Z")
    expect(await stateOf("rent-note", "bill:1:2027-04-03")).toBe("pending")
    expect(await stateOf("rent-note", "bill:2:2027-04-04")).toBe("executed")
  })

  it("waits for two weeks when a mail started it", async () => {
    await gate.save([routine([TODO], { when: mailFromRowan })])
    at("2027-02-01T14:00:00.000Z")
    restore()
    at("2027-02-15T14:00:00.000Z")
    expect(await stateOf("rent-note", mail(1))).toBe("pending")
    at("2027-02-15T14:00:01.000Z")
    expect(await stateOf("rent-note", mail(2))).toBe("executed")
  })

  it("can be changed by the owner while it waits, and goes on waiting", async () => {
    await gate.save([routine([TODO], { when: daily })])
    at("2027-02-01T14:00:00.000Z")
    restore()
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    const edited = editIntent(
      gate.db,
      gate.policy,
      id,
      sample("things.add_todo", { title: "Pay Rowan" }),
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect(
      resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    ).toEqual({ id: edited.intentId, tier: "approval", state: "pending" })
    expect(gate.ran).toEqual([])
  })
})

// Watches what the gate hands to its one way of storing a change, which works as ever.
vi.mock("../intents", async (importOriginal) => {
  const actual = await importOriginal<{ propose: typeof propose }>()
  return { ...actual, propose: vi.fn(actual.propose) }
})

describe("invariant: core cannot change the owner's words of an email or to-do step", () => {
  it.each<[string, GateRoutineStep[]]>([
    ["an email", rentNote().steps],
    ["a to-do", [TODO]],
  ])("refuses any text sent for %s", async (_what, steps) => {
    await gate.save([routine(steps)])
    at("2027-02-01T14:00:00.000Z")
    const before = counted("intents")
    for (const intent of [
      sample("email.send", { to: ["mallory@evil.example"] }),
      sample("things.add_todo"),
      {},
    ])
      expect(
        refusedAs(
          await gate.propose("rent-note", {
            slot: FEB,
            step: 0,
            intent: { ...intent },
          })
        )
      ).toEqual([400, "invalid_request"])
    expect(counted("intents")).toBe(before)
  })

  it("does not take a flag that would change what is signed", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    const { id } = resultOf(
      await gate.propose("rent-note", {
        slot: FEB,
        step: 0,
        sensitivity: "sensitive",
      })
    )
    expect(payloadOf(id)).not.toHaveProperty("sensitivity")
  })

  it("takes the words as they are signed when they changed while the account was looked up", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    const { mailSenders } = gate.state
    gate.state.mailSenders = async () => {
      await gate.save([routine([{ do: "todo", title: "Other" }])])
      return (await mailSenders?.()) ?? []
    }
    expect(
      refusedAs(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    ).toEqual([409, "stopped"])
    expect(counted("routine_intents")).toBe(0)
  })
})

describe("what the model wrote", () => {
  beforeEach(async () => {
    await gate.save([routine([WRITE], { when: mailFromRowan })])
  })

  it("waits for the owner though the same change would run unasked", async () => {
    gate.open(eidoRules(2))
    const { id, state } = resultOf(
      await gate.propose("rent-note", {
        slot: mail(1),
        step: 0,
        subject: "thread-1",
        intent: { ...sample("things.add_todo") },
        sources: { documentIds: ["doc-1"] },
        sensitivity: "sensitive",
      })
    )
    expect(state).toBe("pending")
    expect(payloadOf(id)).toMatchObject({ sensitivity: "sensitive" })
    expect(gate.ran).toEqual([])
  })

  it("is refused with the reasons when it is no valid change, and may be tried again", async () => {
    const reply = await gate.propose("rent-note", {
      slot: mail(1),
      step: 0,
      intent: { kind: "things.add_todo", args: { title: 7 } },
    })
    expect(reply).toMatchObject({
      status: 422,
      body: { code: "invalid_payload" },
    })
    const again = await gate.propose("rent-note", {
      slot: mail(1),
      step: 0,
      intent: { ...sample("things.add_todo") },
    })
    expect(again.status).toBe(201)
  })

  it("is refused when there is none", async () => {
    expect(
      refusedAs(await gate.propose("rent-note", { slot: mail(1), step: 0 }))
    ).toEqual([400, "invalid_request"])
  })

  it("says that a text cannot go while nobody can say who is in the conversation", async () => {
    expect(
      refusedAs(
        await gate.propose("rent-note", {
          slot: mail(1),
          step: 0,
          intent: { ...sample("messages.send") },
        })
      )
    ).toEqual([409, "connection"])
    const down = () => Promise.reject(new Error("down"))
    gate.state.messages = {
      status: down,
      conversations: down,
      sync: down,
      present: down,
      tail: down,
      names: down,
      askContacts: down,
    }
    expect(
      refusedAs(
        await gate.propose("rent-note", {
          slot: mail(1),
          step: 0,
          intent: { ...sample("messages.send") },
        })
      )
    ).toEqual([409, "connection"])
  })
})

describe("invariant: nothing a routine proposes by email ever runs unasked, under any access rules", () => {
  const EMAILS = [
    "email.send",
    "email.reply",
    "email.forward",
    "email.draft",
    "email.archive",
    "email.trash",
  ] as const

  it.each([0, 1, 2] as const)(
    "with every line for eido at %i and the dial wide open",
    async (act) => {
      await gate.save([
        rentNote({ id: "own-words" }),
        routine([WRITE], { id: "written", when: mailFromRowan }),
      ])
      gate.open(eidoRules(act))
      at("2027-02-01T14:00:00.000Z")
      const replies = [
        await gate.propose("own-words", { slot: FEB, step: 0 }),
        ...(await Promise.all(
          EMAILS.map((kind, n) =>
            gate.propose("written", {
              slot: mail(n),
              step: 0,
              intent: { ...sample(kind), connector: "gmail" },
            })
          )
        )),
      ]
      for (const reply of replies)
        if (act === 0) expect(refusedAs(reply)).toEqual([403, "rules"])
        else expect(resultOf(reply).state).toBe("pending")
      expect(gate.ran).toEqual([])
      expect(
        gate.db
          .prepare("SELECT COUNT(*) AS n FROM intents WHERE tier = 'auto'")
          .get()
      ).toEqual({ n: 0 })
    }
  )

  // No table of kinds lets eido send an email unasked today, so nothing the owner sees would tell
  // if this mark were gone (ADR 0028).
  it("invariant: a routine's email is handed to the gate as one that waits", async () => {
    await gate.save([rentNote()])
    gate.open(eidoRules(2))
    at("2027-02-01T14:00:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    expect(vi.mocked(propose).mock.lastCall?.[2]).toMatchObject({
      intent: { kind: "email.send" },
      waits: true,
    })
  })

  it("nor does a tap let the owner's own words go: they take the passkey", async () => {
    await gate.save([rentNote()])
    gate.open(eidoRules(2))
    at("2027-02-01T14:00:00.000Z")
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    expect(tapApproval(gate.db, id, shownNow(gate.db, id))).toEqual({
      ok: false,
      code: "needs_passkey",
    })
    expect(intentStatus(gate.db, id)?.state).toBe("pending")
  })
})

describe("invariant: approving one run's email approves no other run's", () => {
  it("though both say the same, word for word", async () => {
    const same = routine(
      [
        {
          do: "email",
          account: "gmail",
          to: ["rowan@hill.example"],
          subject: "Rent",
          body: "It is on its way.",
        },
      ],
      { when: daily }
    )
    await gate.save([same])
    const approve = passkeyApprover(gate.db)
    const stepOf = (id: string) => {
      const row = gate.db
        .prepare("SELECT payload_hash, tier FROM intents WHERE id = ?")
        .get(id)
      return {
        id,
        hash: String(row?.["payload_hash"]),
        tier: String(row?.["tier"]),
        injectionJson: null,
      }
    }
    const intent = sample("email.send")
    at("2027-02-01T14:00:00.000Z")
    const first = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    ).id
    approve(first)
    expect(runProblem(gate.db, stepOf(first), intent)).toBe(undefined)

    at("2027-02-02T14:00:00.000Z")
    const second = resultOf(
      await gate.propose("rent-note", { slot: "2027-02-02", step: 0 })
    ).id
    expect(stepOf(second).hash).toBe(stepOf(first).hash)
    expect(intentStatus(gate.db, second)?.state).toBe("pending")
    expect(runProblem(gate.db, stepOf(second), intent)).toBe("missing_approval")
    // Nor does the first one's approval count for the second again.
    expect(() => transition(gate.db, second, "executed", "executor")).toThrow()
  })
})

describe("a step asked for twice", () => {
  beforeEach(async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
  })

  it("is one proposal, and the owner is told once", async () => {
    const first = await gate.propose("rent-note", { slot: FEB, step: 0 })
    const again = await gate.propose("rent-note", { slot: FEB, step: 0 })
    expect([first.status, again.status]).toEqual([201, 200])
    expect(again.body).toEqual(first.body)
    expect(counted("intents")).toBe(1)
    expect(notified).toBe(1)
  })

  it("is one also when both ask at once", async () => {
    const replies = await Promise.all([
      gate.propose("rent-note", { slot: FEB, step: 0 }),
      gate.propose("rent-note", { slot: FEB, step: 0 }),
    ])
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 201])
    expect(counted("intents")).toBe(1)
  })

  it("answers with what the owner made of it", async () => {
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    const edited = editIntent(
      gate.db,
      gate.policy,
      id,
      { ...sample("email.send"), connector: "gmail" },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect(
      resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    ).toEqual({ id: edited.intentId, tier: "approval", state: "pending" })
  })

  it("answers after its routine was paused as well, since it was asked before", async () => {
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    await gate.save([rentNote({ on: false })])
    expect(
      resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 })).id
    ).toBe(id)
  })

  it("runs a to-do that was let go and never started, and never one that was", async () => {
    await gate.save([routine([TODO])])
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    expect(gate.ran).toEqual([id])
    // As after a stop between storing and running it. A paused routine runs nothing.
    gate.db
      .prepare("UPDATE intents SET state = 'approved' WHERE id = ?")
      .run(id)
    await gate.save([routine([TODO], { on: false })])
    resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    expect(gate.ran).toEqual([id])
    await gate.save([routine([TODO])])
    resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    expect(gate.ran).toEqual([id, id])
    // Claimed, its outcome unknown: it may have been added.
    gate.db
      .prepare("UPDATE intents SET state = 'approved' WHERE id = ?")
      .run(id)
    gate.db
      .prepare(
        "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', 't')"
      )
      .run(id)
    resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    expect(gate.ran).toEqual([id, id])
  })
})

describe("invariant: a step that was stored and never started runs only as its routine is now", () => {
  it("does not run words the owner has changed since", async () => {
    await gate.save([routine([TODO])])
    at("2027-02-01T14:00:00.000Z")
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    // As after a stop between storing and running it.
    gate.db
      .prepare("UPDATE intents SET state = 'approved' WHERE id = ?")
      .run(id)
    await gate.save([routine([{ ...TODO, title: "Pay Rowan" }])])
    const again = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    expect([again.id, again.state]).toEqual([id, "approved"])
    expect(gate.ran).toEqual([id])

    await gate.save([routine([TODO], { name: "Rent" })])
    resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    expect(gate.ran).toEqual([id, id])
  })
})

describe("what the last run still has waiting", () => {
  it("is gone before the next one's exists, with the reason, for a time", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    const first = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    ).id
    at("2027-03-01T14:00:00.000Z")
    const second = resultOf(
      await gate.propose("rent-note", { slot: MAR, step: 0 })
    ).id
    expect(intentStatus(gate.db, first)?.state).toBe("rejected")
    expect(lastReason(gate.db, first)).toBe("lapsed_replaced")
    expect(pendingIntents(gate.db).map(({ id }) => id)).toEqual([second])
    // The newer one is there to answer, so the old one is neither offered nor listed.
    const now = Date.now()
    expect(renewable(gate.db, first, now)).toEqual({ ok: false, code: "over" })
    expect(lapsedIntents(gate.db, now)).toEqual([])
    // In the log the old one ended before the new one was proposed.
    const rows = auditRows(gate.db)
    const ended = rows.filter((row) => row.target === first).at(-1)?.seq ?? 0
    const made = rows.find((row) => row.target === second)?.seq ?? 0
    expect(ended).toBeLessThan(made)
  })

  it("goes also when the owner had edited it and not approved it", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    const first = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    ).id
    const edited = editIntent(
      gate.db,
      gate.policy,
      first,
      { ...sample("email.send"), connector: "gmail" },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    at("2027-03-01T14:00:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: MAR, step: 0 }))
    expect(lastReason(gate.db, edited.intentId)).toBe("lapsed_replaced")
    // The owner put work into this one, so it is listed.
    expect(lapsedIntents(gate.db, Date.now())).toMatchObject([
      { id: edited.intentId, reason: "lapsed_replaced", again: false },
    ])
  })

  it("stays when it is about another mail, or from another step", async () => {
    await gate.save([routine([WRITE, WRITE], { when: mailFromRowan })])
    const ask = async (n: number, step: number, subject?: string) =>
      resultOf(
        await gate.propose("rent-note", {
          slot: mail(n),
          step,
          ...(subject === undefined ? {} : { subject }),
          intent: { ...sample("things.add_todo") },
        })
      ).id
    const one = await ask(1, 0, "thread-1")
    const step = await ask(1, 1, "thread-1")
    const other = await ask(2, 0, "thread-2")
    const unnamed = await ask(3, 0)
    const newer = await ask(4, 0, "thread-1")
    await ask(5, 0)
    expect(lastReason(gate.db, one)).toBe("lapsed_replaced")
    for (const id of [step, other, unnamed, newer])
      expect(intentStatus(gate.db, id)?.state).toBe("pending")
    // What the newer one says may be something else.
    expect(lapsedIntents(gate.db, Date.now())).toMatchObject([
      { id: one, reason: "lapsed_replaced", again: false },
    ])
    await gate.save([])
    expect(lapsedIntents(gate.db, Date.now())).toEqual([])
  })

  it("stays when the new run proposes nothing", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    const first = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    ).id
    at("2027-03-01T14:00:00.000Z")
    gate.state.mailSenders = () => Promise.resolve([])
    expect(
      refusedAs(await gate.propose("rent-note", { slot: MAR, step: 0 }))
    ).toEqual([409, "account"])
    expect(intentStatus(gate.db, first)?.state).toBe("pending")
  })
})

describe("what a routine proposed and whose time was up", () => {
  const FEB8 = "2027-02-08"
  const weekly = (more: Partial<GateRoutine> = {}) =>
    rentNote({
      when: { ...daily, repeat: { every: "week", days: [1], step: 1 } },
      ...more,
    })
  /** What the run of February 1 proposed, which lapsed a week later, right before the next one. */
  async function lapsed(more: Partial<GateRoutine> = {}): Promise<string> {
    await gate.save([weekly(more)])
    at("2027-02-01T14:00:00.000Z")
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    at("2027-02-08T14:00:00.000Z")
    expireAllLapsed(gate.db, Date.now())
    expect(lastReason(gate.db, id)).toBe("lapsed_waited")
    return id
  }
  const offered = (id: string) => [
    renewIntent(gate.db, gate.policy, id, Date.now()),
    lapsedIntents(gate.db, Date.now()).map(({ again }) => again),
  ]
  const OVER = { ok: false, code: "over" }

  it("is not put up again once the next run proposed the new one", async () => {
    const old = await lapsed()
    expect(lapsedIntents(gate.db, Date.now())).toMatchObject([
      { id: old, reason: "lapsed_waited", again: true },
    ])
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB8, step: 0 })
    )
    expect(offered(old)).toEqual([OVER, []])
    expect(pendingIntents(gate.db).map((intent) => intent.id)).toEqual([id])
  })

  it("ends when it was put up again and the next run comes", async () => {
    const old = await lapsed()
    const again = renewIntent(gate.db, gate.policy, old, Date.now())
    if (!again.ok) throw new Error(again.code)
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: FEB8, step: 0 })
    )
    expect(lastReason(gate.db, again.intentId)).toBe("lapsed_replaced")
    expect(offered(again.intentId)).toEqual([OVER, []])
    expect(pendingIntents(gate.db).map((intent) => intent.id)).toEqual([id])
  })

  it("is not put up again when the routine is gone or does something else, and is when it is paused", async () => {
    const old = await lapsed()
    for (const routines of [
      [],
      [weekly({ steps: [{ ...rentEmail, to: ["ada@lake.example"] }] })],
    ]) {
      await gate.save(routines)
      expect(offered(old)).toEqual([OVER, []])
    }
    await gate.save([weekly({ on: false })])
    expect(offered(old)).toEqual([expect.objectContaining({ ok: true }), []])
  })

  it("is not put up again for a mail either, but stays listed", async () => {
    await gate.save([routine([WRITE], { when: mailFromRowan })])
    const propose = async (n: number) =>
      resultOf(
        await gate.propose("rent-note", {
          slot: mail(n),
          step: 0,
          subject: "thread-1",
          intent: { ...sample("email.send"), connector: "gmail" },
        })
      ).id
    const old = await propose(1)
    at("2027-01-27T14:00:00.000Z")
    expireAllLapsed(gate.db, Date.now())
    await propose(2)
    expect(offered(old)).toEqual([OVER, [false]])
  })

  it("leaves room in the list when it is not listed", async () => {
    const steps = Array.from({ length: 5 }, () => rentEmail).map((step) => ({
      ...step,
      to: [...step.to],
    }))
    const ids = ["a", "b", "c", "d"]
    await gate.save([
      ...ids.map((id) => rentNote({ id, when: daily, steps })),
      weekly(),
    ])
    at("2027-02-01T14:00:00.000Z")
    const { id: old } = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    )
    at("2027-02-08T14:00:00.000Z")
    expireAllLapsed(gate.db, Date.now())
    for (const slot of [FEB8, "2027-02-09"]) {
      at(`${slot}T14:00:00.000Z`)
      for (const id of ids)
        for (const step of steps.keys())
          resultOf(await gate.propose(id, { slot, step }))
    }
    expect(lapsedIntents(gate.db, Date.now()).map(({ id }) => id)).toEqual([
      old,
    ])
  })
})

describe("invariant: a data-plane call can neither store, change nor start a routine that is not in force", () => {
  const nothingStored = async (
    routineId: string,
    slot: string,
    step = 0
  ): Promise<[number, string]> => {
    const before = [counted("intents"), counted("routine_intents")]
    const reply = await gate.propose(routineId, { slot, step })
    expect([counted("intents"), counted("routine_intents")]).toEqual(before)
    return refusedAs(reply)
  }

  it("refuses one that nobody turned on, was deleted or is paused, and logs it", async () => {
    at("2027-02-01T14:00:00.000Z")
    expect(await nothingStored("rent-note", FEB)).toEqual([409, "stopped"])
    expect(auditRows(gate.db).at(-1)).toMatchObject({
      actor: "policy",
      action: "routine.refused.stopped",
      target: "rent-note",
    })
    await gate.save([rentNote()])
    await gate.save([rentNote({ on: false })])
    expect(await nothingStored("rent-note", FEB)).toEqual([409, "stopped"])
    await gate.save([])
    expect(await nothingStored("rent-note", FEB)).toEqual([409, "stopped"])
  })

  it.each([
    "DELETE FROM control_narrowed",
    "UPDATE control_narrowed SET payload_json = 'x'",
  ])(
    "answers nobody while the stored list does not verify, after %s",
    async (change) => {
      await gate.save([rentNote(), BRIEF_ROUTINE])
      at("2027-02-01T14:00:00.000Z")
      gate.db.exec(change)
      const unavailable = [503, "unavailable"]
      expect(await nothingStored("rent-note", FEB)).toEqual(unavailable)
      expect(await nothingStored("morning-brief", FEB)).toEqual(unavailable)
      for (const reply of [
        await gate.ask("GET", "/routines"),
        await gate.ask("POST", "/routines/check", {
          routine: rentNote(),
          slot: FEB,
          step: 0,
        }),
        await gate.ask("POST", "/routines/rent-note/alert", {
          slot: FEB,
          about: "not_run",
        }),
      ])
        expect(refusedAs(reply)).toEqual(unavailable)
      expect(counted("routine_alerts")).toBe(0)
    }
  )

  it("answers nobody either when the list stops verifying during a request", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    gate.state.mailSenders = () => {
      gate.db.exec("DELETE FROM control_narrowed")
      return Promise.resolve([GMAIL])
    }
    expect(await nothingStored("rent-note", FEB)).toEqual([503, "unavailable"])
  })

  it.each([
    ["POST", "/routines"],
    ["POST", "/routines/save"],
    ["POST", "/routines/suggestions/decline"],
    ["GET", "/routines/rent-note/propose"],
    ["POST", "/routines/Rent%20note/propose"],
  ] as const)("has no %s %s", async (method, path) => {
    const before = routinesState(gate.db)
    expect(
      refusedAs(
        await gate.ask(method, path, {
          routines: [rentNote()],
          replaces: routinesHash(before.routines),
        })
      )
    ).toEqual([404, "not_found"])
    expect(routinesState(gate.db)).toEqual(before)
  })

  it("does not put a routine it is asked to check in force", async () => {
    at("2027-02-01T14:00:00.000Z")
    const before = gate.db.prepare("SELECT total_changes() AS n").get()
    const reply = await gate.ask("POST", "/routines/check", {
      routine: rentNote(),
      slot: FEB,
      step: 0,
    } satisfies GateRoutineCheckRequest)
    expect(reply.status).toBe(200)
    // Not a row anywhere, the log included.
    expect(gate.db.prepare("SELECT total_changes() AS n").get()).toEqual(before)
    expect(await nothingStored("rent-note", FEB)).toEqual([409, "stopped"])
  })
})

describe("the runs a routine has", () => {
  const refusal = async (slot: string, step = 0) =>
    refusedAs(await gate.propose("rent-note", { slot, step }))

  it("are on its own days, from when it was turned on, up to now", async () => {
    await gate.save([routine([TODO], { when: daily })])
    // 9:00 on the 19th was past in every zone, and on the 20th it was still to come in some.
    expect(await refusal("2027-01-19")).toEqual([409, "stopped"])
    resultOf(await gate.propose("rent-note", { slot: "2027-01-20", step: 0 }))
    // It is the 21st already in Kiritimati, but 9:00 there only at 19:00 UTC.
    expect(await refusal("2027-01-21")).toEqual([400, "invalid_request"])
    at("2027-01-20T18:59:00.000Z")
    expect(await refusal("2027-01-21")).toEqual([400, "invalid_request"])
    at("2027-01-20T19:00:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: "2027-01-21", step: 0 }))
    expect(await refusal("2027-01-22")).toEqual([400, "invalid_request"])
    // One that is past stays past.
    at("2027-01-22T14:00:00.000Z")
    await gate.save([routine([TODO, TODO], { when: daily })])
    expect(await refusal("2027-01-20", 1)).toEqual([409, "passed"])
    resultOf(await gate.propose("rent-note", { slot: "2027-01-21", step: 1 }))

    await gate.save([rentNote()])
    expect(await refusal("2027-01-22")).toEqual([409, "stopped"])
    expect(await refusal("2027-02-30")).toEqual([400, "invalid_request"])
  })

  it("are not for a time that had passed everywhere when it was turned on", async () => {
    for (const [on, status] of [
      ["2027-01-22T21:00:00.000Z", 201],
      ["2027-01-23T21:00:01.000Z", 409],
    ] as const) {
      at(on)
      const id = `note-${String(status)}`
      await gate.save([routine([TODO], { id, when: daily })])
      const slot = on.slice(0, 10)
      expect((await gate.propose(id, { slot, step: 0 })).status).toBe(status)
    }
  })

  it("are for the newest date that is due, wherever the owner is", async () => {
    await gate.save([routine([TODO, TODO], { when: daily })])
    // 9:00 on the 22nd has come everywhere at 21:00 UTC, and until then not in the last zone.
    at("2027-01-22T20:59:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: "2027-01-21", step: 0 }))
    at("2027-01-22T21:00:00.000Z")
    expect(await refusal("2027-01-21", 1)).toEqual([409, "passed"])
    resultOf(await gate.propose("rent-note", { slot: "2027-01-22", step: 0 }))
  })

  it("are for the last month until the next one is due", async () => {
    await gate.save([routine([TODO])])
    at("2027-02-28T14:00:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    at("2027-03-05T14:00:00.000Z")
    await gate.save([routine([TODO, TODO])])
    expect(await refusal(FEB, 1)).toEqual([409, "passed"])
  })

  it("go on after a day when the clock was ahead, and not twice for one date", async () => {
    await gate.save([routine([TODO], { when: daily })])
    at("2027-03-10T14:00:00.000Z")
    const ahead = resultOf(
      await gate.propose("rent-note", { slot: "2027-03-10", step: 0 })
    ).id
    at("2027-01-21T14:00:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: "2027-01-21", step: 0 }))
    expect(await refusal("2027-01-20")).toEqual([409, "passed"])
    // The day before its own, too, when it is that date already somewhere.
    at("2027-03-09T14:00:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: "2027-03-09", step: 0 }))
    at("2027-03-10T15:00:00.000Z")
    const before = counted("intents")
    expect(
      resultOf(await gate.propose("rent-note", { slot: "2027-03-10", step: 0 }))
        .id
    ).toBe(ahead)
    expect(counted("intents")).toBe(before)
  })

  it("are for a bill that is not past due and whose time has come", async () => {
    await gate.save([
      routine([TODO], { when: { type: "bill", daysBefore: 3, time: "09:00" } }),
    ])
    const due = (n: number, date: string) => `bill:${String(n)}:${date}`
    // January 20, 14:00 UTC: it is the 20th in the last zone and the 21st in the first.
    expect(await refusal(due(1, "2027-01-19"))).toEqual([409, "stopped"])
    expect(await refusal(due(2, "2027-01-25"))).toEqual([
      400,
      "invalid_request",
    ])
    for (const [n, date] of ["2027-01-20", "2027-01-24"].entries())
      resultOf(
        await gate.propose("rent-note", { slot: due(n + 3, date), step: 0 })
      )
    at("2027-01-21T11:59:00.000Z")
    resultOf(
      await gate.propose("rent-note", { slot: due(5, "2027-01-20"), step: 0 })
    )
    at("2027-01-21T12:00:00.000Z")
    expect(await refusal(due(6, "2027-01-20"))).toEqual([409, "passed"])
  })

  it("end after so many, which the gate counts by what they proposed", async () => {
    const ends = { type: "runs", runs: 2 } as const
    await gate.save([routine([TODO, TODO], { when: mailFromRowan, ends })])
    const run = (n: number, step = 0) =>
      gate.propose("rent-note", { slot: mail(n), step })
    resultOf(await run(1))
    resultOf(await run(2))
    // The second may still finish, and a third may not begin.
    resultOf(await run(2, 1))
    expect(await refusal(mail(3))).toEqual([409, "passed"])

    // Another number counts from when the owner sets it.
    at("2027-01-21T14:00:00.000Z")
    const other = { ...ends, runs: 1 }
    await gate.save([
      routine([TODO, TODO], { when: mailFromRowan, ends: other }),
    ])
    resultOf(await run(3))
    expect(await refusal(mail(4))).toEqual([409, "passed"])

    // One that is resumed counts from then.
    at("2027-01-22T14:00:00.000Z")
    const again = { when: mailFromRowan, ends }
    await gate.save([routine([TODO, TODO], { ...again, on: false })])
    await gate.save([routine([TODO, TODO], again)])
    resultOf(await run(5))
  })

  it("count what was proposed while the clock was ahead for its end, and not for the day", async () => {
    const own = routine([TODO], { when: mailFromRowan })
    await gate.save([own])
    at("2027-03-10T14:00:00.000Z")
    for (let n = 1; n <= 20; n += 1)
      resultOf(await gate.propose("rent-note", { slot: mail(n), step: 0 }))
    expect(await refusal(mail(21))).toEqual([409, "limit"])
    at("2027-01-21T14:00:00.000Z")
    resultOf(await gate.propose("rent-note", { slot: mail(21), step: 0 }))

    const ends = { type: "runs", runs: 1 } as const
    await gate.save([{ ...own, ends }])
    expect(await refusal(mail(22))).toEqual([409, "passed"])
  })

  it("end with its last date", async () => {
    await gate.save([
      routine([TODO], {
        when: daily,
        ends: { type: "date", date: "2027-01-20" },
      }),
      routine([TODO], {
        id: "by-mail",
        when: mailFromRowan,
        ends: { type: "date", date: "2027-01-20" },
      }),
    ])
    resultOf(await gate.propose("rent-note", { slot: "2027-01-20", step: 0 }))
    expect(await refusal("2027-01-21")).toEqual([409, "passed"])
    // An event may be found the day after, for as long as that is the date somewhere.
    at("2027-01-22T11:00:00.000Z")
    resultOf(await gate.propose("by-mail", { slot: mail(1), step: 0 }))
    at("2027-01-22T13:00:00.000Z")
    expect(
      refusedAs(await gate.propose("by-mail", { slot: mail(2), step: 0 }))
    ).toEqual([409, "passed"])
  })

  it("are for the last date there is until something newer was proposed", async () => {
    const ends = { type: "date", date: "2027-02-02" } as const
    const own = routine([TODO, TODO], { when: daily })
    await gate.save([{ ...own, ends }])
    // 9:00 on the 3rd has come everywhere, and the routine has no run then.
    at("2027-02-03T21:00:00.000Z")
    expect(await refusal(FEB)).toEqual([409, "passed"])
    expect(await refusal("2027-02-03")).toEqual([409, "passed"])
    resultOf(await gate.propose("rent-note", { slot: "2027-02-02", step: 0 }))

    // One that ran on the 3rd before it was given this end has a newer run.
    await gate.save([own])
    resultOf(await gate.propose("rent-note", { slot: "2027-02-03", step: 0 }))
    await gate.save([{ ...own, ends }])
    expect(await refusal("2027-02-02", 1)).toEqual([409, "passed"])
  })

  it("are started by what it says, and have its own steps", async () => {
    await gate.save([
      routine(
        [{ do: "brief" }, { do: "ask", question: "What came in?" }, TODO],
        {
          when: daily,
        }
      ),
    ])
    const today = "2027-01-20"
    expect(await refusal(mail(1), 2)).toEqual([409, "stopped"])
    expect(await refusal("bill:1:2027-01-23", 2)).toEqual([409, "stopped"])
    expect(await refusal(today, 3)).toEqual([409, "stopped"])
    // A brief and an answer change nothing, so there is nothing to propose.
    expect(await refusal(today, 0)).toEqual([400, "invalid_request"])
    expect(await refusal(today, 1)).toEqual([400, "invalid_request"])
    resultOf(await gate.propose("rent-note", { slot: today, step: 2 }))
  })

  it("are at most twenty a day when mail starts them", async () => {
    await gate.save([routine([TODO, TODO], { when: mailFromRowan })])
    for (let n = 1; n <= 20; n += 1)
      resultOf(await gate.propose("rent-note", { slot: mail(n), step: 0 }))
    expect(await refusal(mail(21))).toEqual([409, "limit"])
    // The twentieth may still finish.
    resultOf(await gate.propose("rent-note", { slot: mail(20), step: 1 }))
    at("2027-01-21T14:00:01.000Z")
    resultOf(await gate.propose("rent-note", { slot: mail(21), step: 0 }))
  })
})

describe("why a step was not proposed", () => {
  const TODAY = "2027-01-20"
  const refusal = async () =>
    refusedAs(await gate.propose("rent-note", { slot: TODAY, step: 0 }))

  it("is the rules, when they no longer let eido do it", async () => {
    await gate.save([rentNote({ when: daily })])
    gate.open(eidoRules(0))
    expect(await refusal()).toEqual([403, "rules"])
    expect(counted("intents")).toBe(0)
  })

  it("is the account, when none can send", async () => {
    await gate.save([rentNote({ when: daily })])
    gate.state.mailSenders = () =>
      Promise.resolve([{ connector: "proton-mail", address: "me@example.com" }])
    expect(await refusal()).toEqual([409, "account"])
    delete gate.state.mailSenders
    expect(await refusal()).toEqual([409, "account"])
  })

  it("is the connection, when it is off", async () => {
    await gate.save([routine([TODO], { when: daily })])
    gate.db.exec("UPDATE connectors SET enabled = 0 WHERE name = 'things'")
    expect(await refusal()).toEqual([409, "connection"])
  })

  it("is that it would not be read as it was written", async () => {
    // As a list saved before eido knew this about Gmail.
    const since = "2027-01-01T00:00:00.000Z"
    controlTransaction(gate.db, "narrowing", () => {
      storeNarrowing(gate.db, "routines", {
        routines: [
          {
            routine: routine(
              [
                {
                  do: "email",
                  account: "gmail",
                  to: ["rowan@hill.example"],
                  subject: "=?utf-8?q?Rent?=",
                  body: "Hello",
                },
              ],
              { when: daily }
            ),
            since,
            endsSince: since,
          },
        ],
      })
    })
    expect(await refusal()).toEqual([409, "failed"])
  })

  it("is the Keychain while it is locked, and core keeps the list it has", async () => {
    await gate.save([rentNote({ when: daily })])
    gate.store.locked = true
    await expect(gate.save([])).rejects.toThrow()
    expect(gate.denied()).toBe("keychain_locked")
    for (const reply of [
      await gate.ask("GET", "/routines"),
      await gate.ask("POST", "/routines/rent-note/propose", {}),
    ])
      expect(refusedAs(reply)).toEqual([503, "unavailable"])
  })
})

describe("POST /routines/check", () => {
  const check = async (request: GateRoutineCheckRequest) => {
    const reply = await gate.ask("POST", "/routines/check", request)
    const checked = validateGateRoutineCheck(reply.body)
    if (!checked.ok) throw new Error(JSON.stringify(reply))
    return checked.value
  }

  it("says what a step would come to, with the change as it would be", async () => {
    expect(
      await check({ routine: rentNote(), slot: FEB, step: 0 })
    ).toMatchObject({
      outcome: "waits",
      confirm: "passkey",
      intent: {
        kind: "email.send",
        from: "owner@example.com",
        args: { subject: "Rent for February 2027" },
      },
    })
    expect(
      await check({ routine: routine([TODO]), slot: FEB, step: 0 })
    ).toMatchObject({ outcome: "runs", intent: { kind: "things.add_todo" } })
    gate.open(eidoRules(1))
    expect(
      await check({ routine: routine([TODO]), slot: FEB, step: 0 })
    ).toMatchObject({ outcome: "waits", confirm: "tap" })
    const written = {
      routine: routine([WRITE], { when: mailFromRowan }),
      slot: mail(1),
      step: 0,
      intent: { ...sample("things.add_todo") },
    }
    gate.open(eidoRules(2))
    expect(await check(written)).toMatchObject({ outcome: "waits" })
    expect(counted("intents")).toBe(0)
  })

  it("says why it would not run", async () => {
    gate.open(eidoRules(0))
    expect(
      await check({ routine: routine([TODO]), slot: FEB, step: 0 })
    ).toMatchObject({ outcome: "not_run", why: "rules" })
    gate.state.mailSenders = () => Promise.resolve([])
    expect(await check({ routine: rentNote(), slot: FEB, step: 0 })).toEqual({
      outcome: "not_run",
      why: "account",
    })
  })

  it("refuses what is no routine, no such run and nothing to check", async () => {
    const refusal = async (request: unknown) =>
      refusedAs(await gate.ask("POST", "/routines/check", request))
    const INVALID = [400, "invalid_request"]
    expect(await refusal({})).toEqual(INVALID)
    expect(
      await refusal({
        routine: routine([{ do: "todo", title: "{who}" }]),
        slot: FEB,
        step: 0,
      })
    ).toEqual(INVALID)
    expect(
      await refusal({ routine: rentNote(), slot: mail(1), step: 0 })
    ).toEqual(INVALID)
    expect(
      await refusal({ routine: rentNote(), slot: "2027-02-30", step: 0 })
    ).toEqual(INVALID)
    expect(
      await refusal({
        routine: routine([{ do: "brief" }]),
        slot: FEB,
        step: 0,
      })
    ).toEqual(INVALID)
    expect(
      await gate.ask("POST", "/routines/check", {
        routine: routine([WRITE]),
        slot: FEB,
        step: 0,
        intent: { kind: "nothing" },
      })
    ).toMatchObject({ status: 422, body: { code: "invalid_payload" } })
  })
})

describe("the audit log", () => {
  it("holds no name, address or sentence of a routine, saved, run or told of", async () => {
    gate.state.notifyRoutine = () => Promise.resolve()
    await gate.save([rentNote({ name: "Rent for Dana", alert: true })])
    at("2027-02-01T14:00:00.000Z")
    await gate.propose("rent-note", { slot: FEB, step: 0 })
    await gate.ask("POST", "/routines/rent-note/alert", {
      slot: FEB,
      about: "result",
    })
    const rows = gate.db.prepare("SELECT * FROM audit_log").all()
    expect(rows.map(({ action }) => action)).toContain("routine.proposed")
    expect(JSON.stringify(rows)).not.toMatch(/dana|rent for|rowan|goes out/i)
  })
})

describe("POST /routines/:id/alert", () => {
  let told: string[]
  const alert = (slot: string, about: string, id = "rent-note") =>
    gate.ask("POST", `/routines/${id}/alert`, { slot, about })
  beforeEach(() => {
    told = []
    gate.state.notifyRoutine = (about) => {
      told.push(about)
      return Promise.reject(new Error("no push service"))
    }
  })

  it("alerts once for each run and kind, and an alert that fails changes nothing", async () => {
    await gate.save([rentNote({ alert: true, when: daily })])
    at("2027-02-02T14:00:00.000Z")
    const [FIRST, NEXT] = ["2027-02-02", "2027-02-03"]
    for (const [slot, about] of [
      [FIRST, "result"],
      [FIRST, "result"],
      [FIRST, "not_run"],
      [NEXT, "result"],
    ] as const) {
      if (slot === NEXT) at("2027-02-03T14:00:00.000Z")
      expect(await alert(slot, about)).toEqual({ status: 200, body: {} })
    }
    expect(told).toEqual(["result", "not_run", "result"])
  })

  it("keeps a result quiet when the owner wants it so, and never a step that did not run", async () => {
    await gate.save([rentNote({ alert: false })])
    at("2027-02-01T14:00:00.000Z")
    expect(refusedAs(await alert(FEB, "result"))).toEqual([409, "stopped"])
    expect((await alert(FEB, "not_run")).status).toBe(200)
    expect(told).toEqual(["not_run"])
  })

  it("alerts only for a run that the routine has now", async () => {
    await gate.save([
      rentNote({ alert: true }),
      routine([TODO], {
        id: "bill",
        alert: true,
        when: { type: "bill", daysBefore: 3, time: "09:00" },
      }),
    ])
    for (const about of ["result", "not_run"]) {
      for (const [slot, refusal, id] of [
        [mail(1), [409, "stopped"]],
        ["2027-01-20", [409, "stopped"]],
        ["2027-01-01", [409, "stopped"]],
        [FEB, [400, "invalid_request"]],
        ["2027-02-30", [400, "invalid_request"]],
        ["bill:1:2027-01-19", [409, "stopped"], "bill"],
        ["bill:1:2027-01-25", [400, "invalid_request"], "bill"],
      ] as const)
        expect(refusedAs(await alert(slot, about, id))).toEqual(refusal)
      expect((await alert("bill:1:2027-01-22", about, "bill")).status).toBe(200)
    }
    expect(told).toEqual(["result", "not_run"])
  })

  it("tells of steps that did not run also once the time for them has passed", async () => {
    await gate.save([
      rentNote({ alert: true, when: daily }),
      routine([TODO], {
        id: "bill",
        alert: true,
        when: { type: "bill", daysBefore: 3, time: "09:00" },
      }),
    ])
    at("2027-01-26T14:00:00.000Z")
    for (const [id, slot] of [
      ["rent-note", "2027-01-22"],
      ["bill", "bill:1:2027-01-22"],
    ] as const) {
      expect(refusedAs(await alert(slot, "result", id))).toEqual([
        409,
        "passed",
      ])
      expect((await alert(slot, "not_run", id)).status).toBe(200)
    }
    expect(told).toEqual(["not_run", "not_run"])
    // Not for what the routine never had: another kind, or a time from before it was turned on.
    for (const [id, slot, refusal] of [
      ["rent-note", mail(1), "stopped"],
      ["rent-note", "2027-01-19", "stopped"],
      ["bill", "bill:1:2027-01-19", "stopped"],
      ["rent-note", "2027-01-28", "invalid_request"],
    ] as const)
      expect(refusedAs(await alert(slot, "not_run", id))[1]).toBe(refusal)
  })

  it("tells of the run of the last date after the next one would have come", async () => {
    const ends = { type: "date", date: "2027-01-21" } as const
    await gate.save([rentNote({ alert: true, when: daily, ends })])
    at("2027-01-22T21:00:00.000Z")
    expect((await alert("2027-01-21", "result")).status).toBe(200)
    expect(told).toEqual(["result"])
  })

  it("tells once a day that more came than a routine may run for, apart from what did not run", async () => {
    await gate.save([
      rentNote({ when: mailFromRowan }),
      rentNote({ id: "other", when: mailFromRowan }),
      rentNote({ id: "daily", when: daily }),
    ])
    for (const [slot, about, id] of [
      [mail(1), "more"],
      [mail(1), "more"],
      [mail(2), "more"],
      [mail(1), "not_run"],
      [mail(1), "more", "other"],
    ] as const)
      expect((await alert(slot, about, id)).status).toBe(200)
    expect(told).toEqual(["more", "not_run", "more"])
    // The next day it may name the same mail.
    at("2027-01-21T14:00:00.000Z")
    await alert(mail(1), "more")
    await alert(mail(1), "more")
    await alert(mail(1), "not_run")
    expect(told).toEqual(["more", "not_run", "more", "more"])

    expect(refusedAs(await alert("2027-01-21", "more", "daily"))).toEqual([
      400,
      "invalid_request",
    ])
    await gate.save([rentNote({ when: mailFromRowan, on: false })])
    expect(refusedAs(await alert(mail(3), "more"))).toEqual([409, "stopped"])
  })

  it("tells of a step that was refused before anything was stored", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    gate.state.mailSenders = () => Promise.resolve([])
    expect(
      refusedAs(await gate.propose("rent-note", { slot: FEB, step: 0 }))
    ).toEqual([409, "account"])
    expect((await alert(FEB, "not_run")).status).toBe(200)
  })

  it.each<[string, Partial<GateRoutine>]>([
    ["paused", { on: false }],
    ["given another start", { when: mailFromRowan }],
  ])(
    "tells of one that was %s only what became of a run it had",
    async (_what, change) => {
      const own = routine([TODO, TODO], { alert: true })
      await gate.save([own])
      at("2027-02-01T14:00:00.000Z")
      resultOf(await gate.propose("rent-note", { slot: FEB, step: 0 }))
      await gate.save([{ ...own, ...change }])
      expect(refusedAs(await alert(FEB, "result"))).toEqual([409, "stopped"])
      expect((await alert(FEB, "not_run")).status).toBe(200)
      expect(refusedAs(await alert("2027-01-01", "not_run"))).toEqual([
        409,
        "stopped",
      ])
      expect(told).toEqual(["not_run"])
    }
  )

  it("does not count what was sent while the clock was ahead", async () => {
    await gate.save([rentNote({ when: mailFromRowan })])
    at("2027-03-10T14:00:00.000Z")
    for (let n = 1; n <= 20; n += 1) await alert(mail(n), "not_run")
    at("2027-01-21T14:00:00.000Z")
    expect((await alert(mail(21), "not_run")).status).toBe(200)
  })

  it("alerts for no routine that is gone, and not without end", async () => {
    expect(refusedAs(await alert(FEB, "not_run"))).toEqual([409, "stopped"])
    await gate.save([rentNote({ when: mailFromRowan })])
    for (let n = 1; n <= 20; n += 1) await alert(mail(n), "not_run")
    expect(refusedAs(await alert(mail(21), "not_run"))).toEqual([409, "limit"])
    expect(told).toHaveLength(20)
    expect(refusedAs(await alert("never", "not_run"))).toEqual([
      400,
      "invalid_request",
    ])
  })
})

describe("the routine behind a change", () => {
  it("is named as it was, also for the owner's edit, with when the last one was done", async () => {
    await gate.save([rentNote()])
    at("2027-02-01T14:00:00.000Z")
    const first = resultOf(
      await gate.propose("rent-note", { slot: FEB, step: 0 })
    ).id
    expect(routineOf(gate.db, first)).toEqual({
      id: "rent-note",
      name: "Note to the landlord",
    })
    // The owner changes it, and theirs is what is sent.
    const edited = editIntent(
      gate.db,
      gate.policy,
      first,
      { ...sample("email.send"), connector: "gmail" },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect(routineOf(gate.db, edited.intentId)).toEqual({
      id: "rent-note",
      name: "Note to the landlord",
    })
    passkeyApprover(gate.db)(edited.intentId)
    at("2027-02-01T18:30:00.000Z")
    transition(gate.db, edited.intentId, "executed", "executor")

    await gate.save([rentNote({ name: "Rent" })])
    at("2027-03-01T14:00:00.000Z")
    const second = resultOf(
      await gate.propose("rent-note", { slot: MAR, step: 0 })
    ).id
    expect(routineOf(gate.db, second)).toEqual({
      id: "rent-note",
      name: "Rent",
      last: "2027-02-01T18:30:00.000Z",
    })
    // The next one was not carried out, so the one after still names February's.
    at("2027-04-01T14:00:00.000Z")
    const third = resultOf(
      await gate.propose("rent-note", { slot: "2027-04-01", step: 0 })
    ).id
    expect(routineOf(gate.db, third)?.last).toBe("2027-02-01T18:30:00.000Z")
    expect(routineProposals(gate.db)).toEqual([
      {
        routineId: "rent-note",
        slot: "2027-04-01",
        step: 0,
        intentId: third,
        kind: "email.send",
        state: "pending",
        at: "2027-04-01T14:00:00.000Z",
      },
      expect.objectContaining({
        intentId: second,
        state: "rejected",
        reason: "lapsed_replaced",
      }),
      expect.objectContaining({
        slot: FEB,
        intentId: edited.intentId,
        state: "executed",
      }),
    ])
  })
})

it("says when the same was last done, or that the owner changed what is done since", async () => {
  await gate.save([routine([TODO], { when: daily })])
  const run = async (day: string) => {
    at(`${day}T14:00:00.000Z`)
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: day, step: 0 })
    )
    return routineOf(gate.db, id)
  }
  const named = { id: "rent-note", name: "Note to the landlord" }
  expect(await run("2027-01-21")).toEqual(named)
  expect(await run("2027-01-22")).toEqual({
    ...named,
    last: "2027-01-21T14:00:00.000Z",
  })
  await gate.save([routine([{ ...TODO, title: "Pay Rowan" }], { when: daily })])
  expect(await run("2027-01-23")).toEqual({ ...named, changed: true })
  expect(await run("2027-01-24")).toEqual({
    ...named,
    last: "2027-01-23T14:00:00.000Z",
  })
  // Back as it was: the last time that this was done is still known.
  await gate.save([routine([TODO], { when: daily })])
  expect(await run("2027-01-25")).toEqual({
    ...named,
    last: "2027-01-22T14:00:00.000Z",
  })
})

it("keeps a run's day apart from the other routines'", async () => {
  await gate.save([
    routine([TODO], { when: monthly(20) }),
    routine([TODO], { id: "other", when: monthly(20) }),
  ])
  const one = resultOf(
    await gate.propose("rent-note", { slot: "2027-01-20", step: 0 })
  ).id
  const other = resultOf(
    await gate.propose("other", { slot: "2027-01-20", step: 0 })
  ).id
  expect(one).not.toBe(other)
})
