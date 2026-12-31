// Test support for routines: the gate's side of them as the real one behaves, a scheduler on a
// clock the test moves, and invented mail (Rowan Hill, a landlord, at hill.example).
import type { DatabaseSync } from "node:sqlite"
import { GateRequestError, GateUnavailableError } from "@eido/gate"
import {
  EVENT_RUNS_A_DAY,
  FIRST_ZONE,
  LAST_ZONE,
  addDays,
  datesOnEarth,
  dueEverywhere,
  endedBy,
  localInstant,
  parseAmountField,
  parseSlot,
  runsOn,
} from "@eido/schemas"
import type {
  CoreApiRoutineRun,
  GateRoutine,
  GateRoutineAlertRequest,
  GateRoutineCheck,
  GateRoutineCheckRequest,
  GateRoutineInForce,
  GateRoutineProposeRequest,
  RoutineWhy,
} from "@eido/schemas"
import { vi } from "vitest"
import { fakeModel } from "../access/access.test-support"
import type { FakeModel } from "../access/access.test-support"
import { createUnitReader } from "../access/units"
import { markSentComplete, recordSentMail } from "../connectors/mail/sent"
import { sha } from "../context/context.test-support"
import type { IndexedDocument } from "../index/ingest"
import type { MailSignalKind } from "../index/mail-signals"
import { ingestBatch } from "../index/ingest"
import { insertExtraction, insertObligation } from "../ledger/index"
import { parseAddress } from "../propose/draft-recipients"
import { scheduleRoutines } from "./schedule"
import type { RoutineSchedulerDeps } from "./schedule"
import { history } from "./store"
import type { RoutineGate, RoutineModel } from "./types"

export const OWNER = "owner@example.net"
export const ROWAN = "rowan@hill.example"
export const EVE = "eve@evil.example.org"
export const NEW_YORK = "America/New_York"

export type TimeWhen = Extract<GateRoutine["when"], { type: "time" }>

/** On the 1st of every month at 9:00. */
export const MONTHLY: TimeWhen = {
  type: "time",
  time: "09:00",
  repeat: { every: "month", day: 1, step: 1 },
  missed: "once",
}
export const DAILY: TimeWhen = {
  ...MONTHLY,
  repeat: { every: "week", days: [1, 2, 3, 4, 5, 6, 7], step: 1 },
}
export const EMAIL: GateRoutine["steps"][number] = {
  do: "email",
  account: "gmail",
  to: [ROWAN],
  subject: "Rent for {month}",
  body: "Hello Rowan,\n\nThe rent goes out on {next 5}.",
}
export const TODO: GateRoutine["steps"][number] = {
  do: "todo",
  title: "Check the rent for {month}",
}

export const routine = (over: Partial<GateRoutine> = {}): GateRoutine => ({
  id: "rent-note",
  name: "Note to the landlord",
  on: true,
  when: MONTHLY,
  steps: [EMAIL],
  alert: false,
  ...over,
})

export const SINCE = "2027-01-05T12:00:00.000Z"
export const inForce = (
  one: GateRoutine,
  since = SINCE,
  endsSince = since
): GateRoutineInForce => ({ routine: one, since, endsSince })

type Proposal = GateRoutineProposeRequest & { routineId: string; id: string }

/** The gate for core's routines. It refuses the runs that the real one does (its `run.ts`). */
export interface FakeRoutineGate extends RoutineGate {
  /** Its clock: `scheduled` gives it the one it moves. */
  now: () => Date
  routines: GateRoutineInForce[]
  /** Out of reach: every call fails, and nothing is stored. */
  down: boolean
  /** What a change is refused with. */
  refusal: GateRequestError | undefined
  /** Every change it holds, each once however often core asked. */
  proposals: Proposal[]
  /** How often core asked, the repeats too. */
  asked: number
  alerts: (GateRoutineAlertRequest & { routineId: string })[]
  checks: GateRoutineCheckRequest[]
  verdict: GateRoutineCheck
}

export function fakeRoutineGate(
  ...routines: GateRoutineInForce[]
): FakeRoutineGate {
  const reach = (): void => {
    if (gate.down) throw new GateUnavailableError("the gate is not reachable")
  }
  const proposedAt = new Map<string, Date>()
  /** The runs of a routine other than this one that proposed something from then to now. */
  const others = (routineId: string, slot: string, since: number): string[] => [
    ...new Set(
      gate.proposals
        .filter((one) => {
          const at = proposedAt.get(one.id)?.getTime() ?? 0
          return (
            one.routineId === routineId &&
            one.slot !== slot &&
            at >= since &&
            at <= gate.now().getTime()
          )
        })
        .map((one) => one.slot)
    ),
  ]
  /** Why a run is none that the routine has now. */
  function runProblem(
    { routine, since }: GateRoutineInForce,
    slot: string
  ): RoutineWhy | "invalid_request" | undefined {
    const now = gate.now()
    const { when, ends } = routine
    const run = parseSlot(slot)
    if (when.type === "bill" && run.type === "bill") {
      const { earliest, latest } = datesOnEarth(now)
      if (run.due < earliest) return "passed"
      return run.due > addDays(latest, when.daysBefore)
        ? "invalid_request"
        : undefined
    }
    if (when.type !== "time" || run.type !== "time")
      return when.type === run.type ? undefined : "stopped"
    const { date } = run
    if (!runsOn(when, date)) return "stopped"
    if (localInstant(date, when.time, FIRST_ZONE) > now)
      return "invalid_request"
    if (localInstant(date, when.time, LAST_ZONE) < new Date(since))
      return "stopped"
    const until = ends?.type === "date" ? ends.date : undefined
    return [
      ...others(routine.id, slot, 0),
      dueEverywhere(when, now, until) ?? "",
    ].some((later) => later > date)
      ? "passed"
      : undefined
  }
  /** Why a step proposes nothing now. */
  function stepProblem(
    routineId: string,
    { slot, step }: GateRoutineProposeRequest
  ): RoutineWhy | "invalid_request" | undefined {
    const held = gate.routines.find(({ routine }) => routine.id === routineId)
    if (held?.routine.on !== true || held.routine.steps[step] === undefined)
      return "stopped"
    const now = gate.now()
    const run = parseSlot(slot)
    const date =
      run.type === "time" ? run.date : addDays(datesOnEarth(now).earliest, -1)
    const runs = others(routineId, slot, Date.parse(held.endsSince)).length
    if (endedBy(held.routine, { date, runs }) !== undefined) return "passed"
    return (
      runProblem(held, slot) ??
      (run.type !== "time" &&
      others(routineId, slot, now.getTime() - 86_400_000).length >=
        EVENT_RUNS_A_DAY
        ? "limit"
        : undefined)
    )
  }
  /** Why an alert about a run is not sent. A run whose time passed may still say so. */
  function alertProblem(
    routineId: string,
    { slot, about }: GateRoutineAlertRequest
  ): RoutineWhy | "invalid_request" | undefined {
    const held = gate.routines.find(({ routine }) => routine.id === routineId)
    if (held === undefined) return "stopped"
    const problem = held.routine.on ? runProblem(held, slot) : "stopped"
    if (about === "result")
      return problem ?? (held.routine.alert ? undefined : "stopped")
    return problem === "passed" ||
      gate.proposals.some(
        (one) => one.routineId === routineId && one.slot === slot
      )
      ? undefined
      : problem
  }
  const gate: FakeRoutineGate = {
    now: () => new Date(),
    routines,
    down: false,
    refusal: undefined,
    proposals: [],
    asked: 0,
    alerts: [],
    checks: [],
    verdict: { outcome: "waits", confirm: "passkey" },
    async list() {
      await Promise.resolve()
      reach()
      return structuredClone(gate.routines)
    },
    async check(request) {
      await Promise.resolve()
      reach()
      gate.checks.push(request)
      return gate.verdict
    },
    async propose(routineId, request) {
      await Promise.resolve()
      reach()
      gate.asked += 1
      const same = gate.proposals.find(
        (one) =>
          one.routineId === routineId &&
          one.slot === request.slot &&
          one.step === request.step
      )
      if (same !== undefined)
        return { id: same.id, tier: "approval", state: "pending" }
      if (gate.refusal !== undefined) throw gate.refusal
      const why = stepProblem(routineId, request)
      if (why !== undefined) throw refusalOf(why)
      const id = `int_${String(gate.proposals.length + 1)}`
      gate.proposals.push({ ...request, routineId, id })
      proposedAt.set(id, gate.now())
      return { id, tier: "approval", state: "pending" }
    },
    async alert(routineId, request) {
      await Promise.resolve()
      reach()
      const why = alertProblem(routineId, request)
      if (why !== undefined) throw refusalOf(why)
      if (
        !gate.alerts.some(
          (one) =>
            one.routineId === routineId &&
            one.slot === request.slot &&
            one.about === request.about
        )
      )
        gate.alerts.push({ ...request, routineId })
    },
  }
  return gate
}

export const refusalOf = (code: string, status = 409): GateRequestError =>
  new GateRequestError(status, code, "refused")

/** The local model as the scheduler reaches it. */
export const reached =
  (model: FakeModel = fakeModel()): (() => Promise<RoutineModel>) =>
  () =>
    Promise.resolve({ queue: model.queue, budgetTokens: 3_000 })

/** The scheduler on a clock the test moves, and the fake gate with it. */
/** The passwords that a stored document and its thread give away. */
export function passwordsIn(
  db: DatabaseSync
): RoutineSchedulerDeps["passwordsOf"] {
  const reader = createUnitReader(
    db,
    () => new Set([OWNER]),
    () => undefined
  )
  return (sha256) =>
    reader.passwordsOf({ ref: { kind: "document", sha256 }, sources: [sha256] })
}

export function scheduled(
  db: DatabaseSync,
  gate: RoutineGate,
  start: string,
  deps: Partial<RoutineSchedulerDeps> = {}
) {
  let current = new Date(start)
  let tick: () => void = () => undefined
  const errors: unknown[] = []
  const state = { stopped: false }
  if ("proposals" in gate) Object.assign(gate, { now: () => current })
  const s = scheduleRoutines(db, {
    gate,
    targets: {},
    passwordsOf: passwordsIn(db),
    timezone: () => Promise.resolve(NEW_YORK),
    own: () => new Set([OWNER]),
    now: () => current,
    setTicker: (fn) => {
      tick = fn
      return () => {
        state.stopped = true
      }
    },
    onError: (error) => errors.push(error),
    ...deps,
  })
  const at = async (to: string): Promise<void> => {
    current = new Date(to)
    tick()
    await s.whenIdle()
  }
  return {
    s,
    state,
    errors,
    settled: () => s.whenIdle(),
    at,
    /** Moves the clock without a tick. */
    set: (to: string): void => {
      current = new Date(to)
    },
    /** Moves the clock and starts a tick without waiting for it. */
    nudge: (to: string): void => {
      current = new Date(to)
      tick()
    },
    /** A tick a minute from after `from` through `to`, as a running Mac makes them. */
    run: async (from: string, to: string): Promise<void> => {
      for (let t = Date.parse(from) + 60_000; t <= Date.parse(to); t += 60_000)
        await at(new Date(t).toISOString())
    },
  }
}

/** What each run of a routine came to, newest first: its slot, state and step outcomes. */
export const runsOf = (db: DatabaseSync, id = "rent-note") =>
  history(db, id).map(({ slot, state, late, leftOut, steps }) => ({
    slot,
    state,
    ...(leftOut === undefined ? {} : { leftOut }),
    ...(late === undefined ? {} : { late }),
    steps: steps.map(({ outcome, why }: CoreApiRoutineRun["steps"][number]) =>
      why === undefined ? outcome : `${outcome}: ${why}`
    ),
  }))

export interface Letter {
  id: string
  from?: string | string[]
  name?: string
  to?: string[]
  date: string
  subject?: string
  body?: string
  inReplyTo?: string
  references?: string[]
  threadId?: string
  autoSubmitted?: string
  signals?: MailSignalKind[]
  /** Whether the host that received it vouched for its one sender. It did unless a test says not. */
  vouched?: boolean
  messageId?: string
  mailbox?: string
  source?: "gmail" | "proton"
}

/** Stores mail as a sync does at `at`, for the entity of the test. */
export function receive(
  db: DatabaseSync,
  entityId: string,
  at: string,
  ...letters: Letter[]
): void {
  vi.setSystemTime(new Date(at))
  ingestBatch(db, {
    connector: "gmail",
    stream: "INBOX",
    documents: letters.map((spec) => letter(spec, entityId)),
    nextCursor: "c",
  })
}

/** Stores mail read from the owner's own sent folder. */
export function send(
  db: DatabaseSync,
  entityId: string,
  at: string,
  ...letters: Letter[]
): void {
  receive(
    db,
    entityId,
    at,
    ...letters.map((spec) => ({ from: OWNER, to: [ROWAN], ...spec }))
  )
  recordSentMail(
    db,
    letters.map(({ id }) => sha(id))
  )
  markSentComplete(db, "gmail")
}

function letter(spec: Letter, entityId: string): IndexedDocument {
  const { id, from = ROWAN, name, to = [OWNER], date } = spec
  const [sender = "", ...others] = [from].flat()
  const author = others.length === 0 ? parseAddress(sender) : null
  return {
    sha256: sha(id),
    source: spec.source ?? "gmail",
    sourceRef: id,
    mime: "message/rfc822",
    entityId,
    title: spec.subject ?? "The roof",
    body: spec.body ?? `Letter ${id}`,
    occurredAt: date,
    headers: {
      messageId: spec.messageId ?? `<${id}@example.invalid>`,
      ...(spec.inReplyTo === undefined ? {} : { inReplyTo: spec.inReplyTo }),
      references: spec.references ?? [],
      ...(spec.threadId === undefined ? {} : { threadId: spec.threadId }),
    },
    addresses: [
      ...[from].flat().map((written) => ({
        role: "from" as const,
        address: written.replace(/^.*<(.*)>$/, "$1"),
      })),
      ...to.map((address) => ({ role: "to" as const, address })),
    ],
    names: [{ role: "from", name: name ?? [from].flat()[0] ?? "" }],
    mailFacts: {
      listUnsubscribe: false,
      ...(spec.autoSubmitted === undefined
        ? {}
        : { autoSubmitted: spec.autoSubmitted }),
    },
    senderVouched: author !== null && spec.vouched !== false,
    mailSignals: (spec.signals ?? []).map((kind) => ({ kind, detail: "fail" })),
    mailboxId: spec.mailbox ?? OWNER,
  }
}

/** Stores a bill as it is read from a stored document, and says its id. */
export async function owe(
  db: DatabaseSync,
  entityId: string,
  docId: string,
  dueAt: string,
  over: {
    /** What the document says is due; null when it names no amount. */
    amount?: string | null
    direction?: "owed"
    suspected?: boolean
  } = {}
): Promise<number> {
  const { amount = "$42.00", direction, suspected = false } = over
  const span = { start: 0, end: 6 }
  const action = `Pay the water bill by ${dueAt}`
  await insertExtraction(db, {
    docId,
    schema: "obligation",
    status: "extracted",
    fields: {
      action: { raw: action, span },
      ...(amount === null
        ? {}
        : {
            amount: parseAmountField(amount, { start: 7, end: 13 }),
          }),
    },
    confidence: { action: 1, ...(amount === null ? {} : { amount: 1 }) },
    model: "local",
    createdAt: new Date().toISOString(),
  })
  return insertObligation(db, {
    entityId,
    action,
    dueAt,
    status: "open",
    docId,
    span,
    injectionSuspected: suspected,
    injectionReasons: suspected ? ["template-marker"] : [],
    ...(direction === undefined ? {} : { direction }),
  })
}

/** Everything in a database, table by table, to see that nothing was written. */
export function contents(db: DatabaseSync): Record<string, unknown[]> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' AND name NOT LIKE '%vocab%'"
    )
    .all()
    .map((row) => String(row["name"]))
  return Object.fromEntries(
    tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])
  )
}
