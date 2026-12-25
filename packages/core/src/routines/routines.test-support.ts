// Test support for routines: the gate's side of them as the real one behaves, a scheduler on a
// clock the test moves, and invented mail (Rowan Hill, a landlord, at hill.example).
import type { DatabaseSync } from "node:sqlite"
import { GateRequestError, GateUnavailableError } from "@eido/gate"
import { parseAmountField } from "@eido/schemas"
import type {
  CoreApiRoutineRun,
  GateRoutine,
  GateRoutineAlertRequest,
  GateRoutineCheck,
  GateRoutineCheckRequest,
  GateRoutineInForce,
  GateRoutineProposeRequest,
} from "@eido/schemas"
import { vi } from "vitest"
import { fakeModel } from "../access/access.test-support"
import type { FakeModel } from "../access/access.test-support"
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

export interface FakeRoutineGate extends RoutineGate {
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
  const gate: FakeRoutineGate = {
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
      if (same === undefined && gate.refusal !== undefined) throw gate.refusal
      const id = same?.id ?? `int_${String(gate.proposals.length + 1)}`
      if (same === undefined) gate.proposals.push({ ...request, routineId, id })
      return { id, tier: "approval", state: "pending" }
    },
    async alert(routineId, request) {
      await Promise.resolve()
      reach()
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

/** The scheduler on a clock the test moves. */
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
  const s = scheduleRoutines(db, {
    gate,
    targets: {},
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
      ...[from].flat().map((address) => ({ role: "from" as const, address })),
      ...to.map((address) => ({ role: "to" as const, address })),
    ],
    names: [{ role: "from", name: name ?? [from].flat()[0] ?? "" }],
    mailFacts: {
      listUnsubscribe: false,
      ...(spec.autoSubmitted === undefined
        ? {}
        : { autoSubmitted: spec.autoSubmitted }),
      ...(author === null || spec.vouched === false
        ? {}
        : { vouchedAuthor: author }),
    },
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
