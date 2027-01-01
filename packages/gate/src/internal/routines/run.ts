import type { DatabaseSync } from "node:sqlite"
import {
  addDays,
  confirmFor,
  datesOnEarth,
  dueEverywhere,
  endedBy,
  EVENT_RUNS_A_DAY,
  FIRST_ZONE,
  isCalendarDate,
  LAST_ZONE,
  localInstant,
  localParts,
  parseSlot,
  runsOn,
  validateIntent,
} from "@eido/schemas"
import type {
  BlankFacts,
  GateProposeResult,
  GateRoutine,
  GateRoutineAlertRequest,
  GateRoutineCheck,
  GateRoutineCheckRequest,
  GateRoutineInForce,
  GateRoutineProposeRequest,
  GateRoutineStep,
  GateRoutineWhen,
  RoutineWhy,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { sendsExactly } from "../sends-exactly"
import { foresee, intentStatus, latestOf, propose } from "../intents"
import type { ProposeInput } from "../intents"
import type { MailSender } from "../mail-senders"
import type { MessagesReader } from "../messages/reader-client"
import { checkProposedSend } from "../messages/proposal"
import type { MessagesSendCheck } from "../messages/proposal"
import { isExecuting } from "../phone/approvals"
import type { ForbiddenReason, Policy } from "../policy"
import { mayHaveRun } from "../restored"
import { atomically } from "../transaction"
import { stepsHash } from "./behind"
import { standInRecipients } from "./suggestions"
import {
  hasProposed,
  lapseEarlier,
  newestDate,
  otherRunsSince,
  proposedFor,
  recordProposed,
  routineRequestKey,
} from "./record"
import { verifiedRoutines } from "./table"
import { emailOf, todoOf } from "./words"

// One step of one run of a routine (ADR 0028). Core says which routine, which run and which step,
// and the gate looks up the rest in the list the owner saved. So core can ask only for what is
// there, on a day it is there for, and once. The change itself goes through `propose` like any of
// eido's own: a routine has no access of its own.

const DAY_MS = 86_400_000

export type RoutineRunState = {
  db: DatabaseSync
  policy: Policy
  notifyPending?: () => void
  /** Alerts the owner's devices that a run has something to show, or did not do a step. */
  notifyRoutine?: (about: GateRoutineAlertRequest["about"]) => Promise<void>
  /** The accounts an email can be sent from now; absent, none can. */
  mailSenders?: () => Promise<readonly MailSender[]>
  messages?: MessagesReader
}

/** Why a step was not proposed. `invalid` is a request that no version of the routine explains. */
export type Refused = {
  ok: false
  why: RoutineWhy | "invalid"
  message: string
}
/** An intent the model wrote that no schema takes; core shows it the errors. */
export type BadIntent = { ok: false; errors: string[] }

const refused = (why: Refused["why"], message: string): Refused => ({
  ok: false,
  why,
  message,
})

type ChangeStep = Extract<GateRoutineStep, { do: "email" | "todo" | "write" }>

/** The date on this Mac. */
const today = (now: Date): string =>
  localParts(now, Intl.DateTimeFormat().resolvedOptions().timeZone).date

/**
 * The dates the blanks of a run are filled in from. A run by the clock has its own. One that mail
 * or a bill started counts from the owner's date, which core knows: undefined when it is that date
 * nowhere on earth.
 */
function factsOf(
  slot: string,
  date: string | undefined,
  now: Date
): BlankFacts | undefined {
  const run = parseSlot(slot)
  if (run.type === "time") return { date: run.date }
  const { earliest, latest } = datesOnEarth(now)
  if (date !== undefined && (date < earliest || date > latest)) return undefined
  return {
    date: date ?? today(now),
    ...(run.type === "bill" ? { due: run.due } : {}),
  }
}

/** Why a run is none that this routine could ever have, or undefined. */
function kindProblem(routine: GateRoutine, slot: string): Refused | undefined {
  const run = parseSlot(slot)
  const date = run.type === "time" ? run.date : run.type === "bill" && run.due
  if (typeof date === "string" && !isCalendarDate(date))
    return refused("invalid", "the run has no real date")
  return run.type === routine.when.type
    ? undefined
    : refused("stopped", "the routine is no longer started this way")
}

/** The step a run may propose, or why it has none. */
function stepOf(
  routine: GateRoutine,
  slot: string,
  at: number
): { ok: true; step: ChangeStep } | Refused {
  const problem = kindProblem(routine, slot)
  if (problem !== undefined) return problem
  const step = routine.steps[at]
  if (step === undefined)
    return refused("stopped", "the routine no longer has this step")
  return step.do === "brief" || step.do === "ask"
    ? refused("invalid", "this step changes nothing")
    : { ok: true, step }
}

/** Why a run on this date is not one the routine has, or undefined. */
function dateProblem(
  db: DatabaseSync,
  { routine, since }: GateRoutineInForce,
  when: Extract<GateRoutineWhen, { type: "time" }>,
  date: string,
  now: Date
): Refused | undefined {
  if (!runsOn(when, date))
    return refused("stopped", "the routine does not run on this date")
  // The gate does not know the owner's zone, so the time counts where it comes first or last.
  if (localInstant(date, when.time, FIRST_ZONE) > now)
    return refused("invalid", "this time has not come anywhere yet")
  if (localInstant(date, when.time, LAST_ZONE) < new Date(since))
    return refused("stopped", "the routine was turned on after this time")
  const last = routine.ends?.type === "date" ? routine.ends.date : undefined
  const passed = [
    newestDate(db, routine.id, now),
    dueEverywhere(when, now, last),
  ].some((later) => later !== undefined && date < later)
  return passed
    ? refused("passed", "a later date of the routine has come since")
    : undefined
}

/** Why a bill that is due then is not one to run for now, or undefined. */
function billProblem(
  { since }: GateRoutineInForce,
  { daysBefore }: Extract<GateRoutineWhen, { type: "bill" }>,
  due: string,
  now: Date
): Refused | undefined {
  if (due < datesOnEarth(new Date(since)).earliest)
    return refused(
      "stopped",
      "the routine was turned on after this bill was due"
    )
  const { earliest, latest } = datesOnEarth(now)
  if (due < earliest) return refused("passed", "the bill is past due")
  return due > addDays(latest, daysBefore)
    ? refused("invalid", "it is too early for this bill everywhere")
    : undefined
}

/** Why a run is none that the routine has now, or undefined. */
function slotProblem(
  db: DatabaseSync,
  held: GateRoutineInForce,
  slot: string,
  now: Date
): Refused | undefined {
  const { when } = held.routine
  const run = parseSlot(slot)
  return (
    kindProblem(held.routine, slot) ??
    (when.type === "time" && run.type === "time"
      ? dateProblem(db, held, when, run.date, now)
      : when.type === "bill" && run.type === "bill"
        ? billProblem(held, when, run.due, now)
        : undefined)
  )
}

/** The step to propose as the routines stand now, or why there is none. */
function planOf(
  db: DatabaseSync,
  routineId: string,
  { slot, step: at }: Pick<GateRoutineProposeRequest, "slot" | "step">,
  now: Date
): { ok: true; routine: GateRoutine; step: ChangeStep } | Refused {
  const held = verifiedRoutines(db).find(
    ({ routine }) => routine.id === routineId
  )
  if (held === undefined)
    return refused("stopped", "no such routine is turned on")
  const { routine, endsSince } = held
  if (!routine.on) return refused("stopped", "the routine is paused")
  const run = parseSlot(slot)
  // An event has no date here. Core runs one that came by the last date until the day after is
  // over, so its routine has ended once that day is past everywhere.
  const date =
    run.type === "time" ? run.date : addDays(datesOnEarth(now).earliest, -1)
  // Only runs that proposed something are known here. Core counts them all, and it alone knows
  // when a mail ended the routine.
  const runs = otherRunsSince(db, routineId, slot, new Date(endsSince))
  if (endedBy(routine, { date, runs }) !== undefined)
    return refused("passed", "the routine has ended")
  const problem = slotProblem(db, held, slot, now)
  if (problem !== undefined) return problem
  const found = stepOf(routine, slot, at)
  if (!found.ok) return found
  const dayAgo = new Date(now.getTime() - DAY_MS)
  if (
    run.type !== "time" &&
    otherRunsSince(db, routineId, slot, dayAgo, now) >= EVENT_RUNS_A_DAY
  )
    return refused(
      "limit",
      `the routine ran ${String(EVENT_RUNS_A_DAY)} times in a day`
    )
  return { ok: true, routine, step: found.step }
}

/**
 * The change a step makes, for `propose`. The owner's words come from the step alone. What the
 * model wrote comes from core. That waits for the owner whatever the rules say, and so does every
 * email: a routine takes only a tap to save, so it must never be what lets one go. So does what may
 * have been done already in a run that a restore from a backup made unknown.
 */
async function inputOf(
  gate: RoutineRunState,
  { id }: Pick<GateRoutine, "id">,
  step: ChangeStep,
  request: Omit<GateRoutineProposeRequest, "step">,
  now: Date
): Promise<{ ok: true; input: ProposeInput } | Refused> {
  const about = {
    taskId: id,
    ...(request.sources ?? {}),
    ...(request.injection === undefined
      ? {}
      : { injection: request.injection }),
    ...(mayHaveRun(gate.db, request.slot, now) ? { waits: true as const } : {}),
  }
  if (step.do === "write") {
    if (request.intent === undefined)
      return refused("invalid", "this step needs the change that was written")
    const { intent, sensitivity } = request
    const messages = await textCheck(gate, intent)
    return messages === "unavailable"
      ? refused("connection", "the Messages reader is not available")
      : {
          ok: true,
          input: {
            ...about,
            intent,
            origin: "proactive",
            waits: true,
            ...(sensitivity === undefined ? {} : { sensitivity }),
            ...(messages === undefined ? {} : { messages }),
          },
        }
  }
  if (request.intent !== undefined)
    return refused("invalid", "this step says only what the owner wrote")
  const facts = factsOf(request.slot, request.date, now)
  if (facts === undefined) return refused("invalid", "that is not today’s date")
  if (step.do === "todo")
    return {
      ok: true,
      input: { ...about, intent: todoOf(step, facts), origin: "task" },
    }
  const from = ((await gate.mailSenders?.()) ?? []).find(
    (sender) => sender.connector === step.account
  )
  if (from === undefined)
    return refused("account", "there is no account to send this from now")
  const intent = emailOf(step, facts, from)
  // The executor sends only what reads back as approved, so the owner is not asked for less.
  if (!(await sendsExactly(from.connector, intent)))
    return refused("failed", "it would not be sent exactly as written")
  return {
    ok: true,
    input: {
      ...about,
      intent,
      origin: "task",
      waits: true,
      ...byStandIn(gate.db, id, intent),
    },
  }
}

/**
 * An email that goes, or is copied, to somebody whom the assistant that suggested the routine named by a stand-in is marked
 * as one with a stand-in is (ADR 0025): it makes nobody known as someone the owner writes to, which
 * would show the assistant their mail.
 */
function byStandIn(
  db: DatabaseSync,
  routineId: string,
  { args }: ReturnType<typeof emailOf>
): Pick<ProposeInput, "wording" | "written"> {
  const unseen = standInRecipients(db, routineId)
  return [...args.to, ...(args.cc ?? [])].some((address) =>
    unseen.has(address.toLowerCase())
  )
    ? { wording: `routine:${routineId}`, written: [] }
    : {}
}

/** What the gate finds out about a text before it stores it, or `unavailable` when nobody can say. */
async function textCheck(
  gate: RoutineRunState,
  intent: unknown
): Promise<MessagesSendCheck | "unavailable" | undefined> {
  const checked = validateIntent(intent)
  if (!checked.ok || checked.value.kind !== "messages.send") return undefined
  try {
    return gate.messages === undefined
      ? "unavailable"
      : await checkProposedSend(gate.db, gate.messages, checked.value.args)
  } catch {
    return "unavailable"
  }
}

/** What the owner is told of a change that policy forbids. Anything not here went wrong. */
const FORBIDDEN_WHY: Readonly<Partial<Record<ForbiddenReason, RoutineWhy>>> = {
  closed: "rules",
  root_not_allowed: "rules",
  conversation_not_allowed: "rules",
  manifest_forbidden: "rules",
  connector_disabled: "connection",
  no_operation: "connection",
  ambiguous_operation: "connection",
  no_writer: "connection",
}

const whyForbidden = (reason: ForbiddenReason): RoutineWhy =>
  FORBIDDEN_WHY[reason] ?? "failed"

/** What a proposal of a routine is about: nothing for a time, else the mail or bill at least. */
const subjectOf = ({
  slot,
  subject,
}: Pick<GateRoutineProposeRequest, "slot" | "subject">): string | null => {
  const run = parseSlot(slot)
  if (run.type === "time") return null
  return subject ?? (run.type === "bill" ? `bill:${run.obligation}` : slot)
}

type Stored = { id: string; stepsHash: string; created: boolean }

/**
 * Proposes one step of one run, or answers with what it proposed before. The routine is looked up
 * again in the transaction that stores the intent: one paused, changed or deleted meanwhile
 * proposes nothing.
 */
async function storeStep(
  gate: RoutineRunState,
  routineId: string,
  request: GateRoutineProposeRequest,
  now: Date
): Promise<({ ok: true } & Stored) | Refused | BadIntent> {
  const { db, policy } = gate
  const { slot, step } = request
  const key = routineRequestKey({ routineId, slot, step })
  const before = proposedFor(db, key)
  if (before !== undefined) return { ok: true, ...before, created: false }
  const first = planOf(db, routineId, request, now)
  if (!first.ok) return first
  const change = await inputOf(gate, first.routine, first.step, request, now)
  if (!change.ok) return change
  return atomically(db, () => {
    const meanwhile = proposedFor(db, key)
    if (meanwhile !== undefined)
      return { ok: true, ...meanwhile, created: false }
    const plan = planOf(db, routineId, request, now)
    if (!plan.ok) return plan
    if (payloadHash(plan.step) !== payloadHash(first.step))
      return refused("stopped", "the routine changed meanwhile")
    // A change the rules do not allow is not stored: the run says why, and the owner has nothing
    // to answer.
    const seen = foresee(db, policy, change.input)
    if (!seen.ok)
      return plan.step.do === "write"
        ? seen
        : refused("failed", "the change would not be a valid one")
    if (seen.decision.tier === "forbidden")
      return refused(
        whyForbidden(seen.decision.reason),
        `eido may not do this: ${seen.decision.reason}`
      )
    const subject = subjectOf(request)
    lapseEarlier(db, routineId, step, subject)
    const result = propose(db, policy, { ...change.input, requestKey: key })
    // It was looked at a moment ago in this same transaction. Throwing keeps what was let go.
    if (!result.ok) throw new Error(`a routine’s change is ${result.code}`)
    recordProposed(
      db,
      plan.routine,
      { slot, step, subject, intentId: result.intentId },
      now
    )
    return {
      ok: true,
      id: result.intentId,
      stepsHash: stepsHash(plan.routine),
      created: true,
    }
  })
}

/** Whether a step that runs without asking was let go and nothing ever tried to run it. */
function notStarted(db: DatabaseSync, id: string): boolean {
  const status = intentStatus(db, id)
  return (
    status?.state === "approved" &&
    status.tier === "auto" &&
    !isExecuting(db, id) &&
    db
      .prepare("SELECT 1 FROM execution_attempts WHERE intent_id = ?")
      .get(id) === undefined
  )
}

/** Whether the routine would propose this step of this run now, from the steps that made it. */
function stillMeant(
  db: DatabaseSync,
  routineId: string,
  request: GateRoutineProposeRequest,
  { stepsHash: from }: Stored,
  now: Date
): boolean {
  const plan = planOf(db, routineId, request, now)
  return plan.ok && stepsHash(plan.routine) === from
}

/** `POST /routines/:id/propose`, once its body is checked. */
export async function proposeStep(
  gate: RoutineRunState,
  routineId: string,
  request: GateRoutineProposeRequest,
  execute?: (id: string) => Promise<unknown>,
  now = new Date()
): Promise<
  | { ok: true; created: boolean; result: GateProposeResult }
  | Refused
  | BadIntent
> {
  const { db } = gate
  const stored = await storeStep(gate, routineId, request, now)
  if (!stored.ok) {
    const why = "why" in stored ? stored.why : "invalid"
    append(db, {
      actor: "policy",
      action: `routine.refused.${why}`,
      target: routineId,
      detailHash: payloadHash({ slot: request.slot, step: request.step, why }),
    })
    return stored
  }
  // Asked for again after a stop between storing and running it, it runs now if the routine would
  // still have it, word for word, and still only once: the executor claims each write.
  if (
    execute !== undefined &&
    notStarted(db, stored.id) &&
    (stored.created || stillMeant(db, routineId, request, stored, now))
  )
    await execute(stored.id)
  // The owner may have changed it since, and theirs is the one that counts.
  const { id } = latestOf(db, stored.id)
  const status = intentStatus(db, id)
  if (status === undefined) throw new Error("a stored intent went missing")
  if (stored.created && status.state === "pending") gate.notifyPending?.()
  return {
    ok: true,
    created: stored.created,
    result: { id, tier: status.tier, state: status.state },
  }
}

/**
 * `POST /routines/check`, once its body is checked: what would become of a step if it ran now. The
 * routine may be one the owner is still writing. Stores and runs nothing.
 */
export async function checkStep(
  gate: RoutineRunState,
  { routine, step: at, ...request }: GateRoutineCheckRequest,
  now = new Date()
): Promise<{ ok: true; check: GateRoutineCheck } | Refused | BadIntent> {
  const found = stepOf(routine, request.slot, at)
  if (!found.ok) return refused("invalid", found.message)
  const { step } = found
  const change = await inputOf(gate, routine, step, request, now)
  if (!change.ok)
    return change.why === "invalid"
      ? change
      : { ok: true, check: { outcome: "not_run", why: change.why } }
  const seen = foresee(gate.db, gate.policy, change.input)
  if (!seen.ok)
    return step.do === "write"
      ? seen
      : { ok: true, check: { outcome: "not_run", why: "failed" } }
  const { decision } = seen
  if (decision.tier === "forbidden")
    return {
      ok: true,
      check: {
        outcome: "not_run",
        why: whyForbidden(decision.reason),
        intent: { ...seen.intent },
      },
    }
  return {
    ok: true,
    check:
      decision.tier === "auto"
        ? { outcome: "runs", intent: { ...seen.intent } }
        : {
            outcome: "waits",
            confirm: confirmFor(seen.intent.kind, false),
            intent: { ...seen.intent },
          },
  }
}

/**
 * `POST /routines/:id/alert`, once its body is checked: one alert for each run and kind, with
 * nothing in it, and only for a run the routine has now. That a run has something to show alerts
 * only when the owner asked for it. That steps did not run they also hear of a run whose time has
 * passed since, and of one that proposed something before they paused or changed the routine. That
 * more came than the routine may run for is told once a day, whichever run it names.
 */
export function alertRun(
  gate: RoutineRunState,
  routineId: string,
  { slot, about }: GateRoutineAlertRequest,
  now = new Date()
): { ok: true } | Refused {
  const { db } = gate
  const sends = atomically(db, () => {
    const held = verifiedRoutines(db).find(
      ({ routine }) => routine.id === routineId
    )
    if (held === undefined)
      return refused("stopped", "no such routine is turned on")
    const problem = held.routine.on
      ? slotProblem(db, held, slot, now)
      : refused("stopped", "the routine is paused")
    const had =
      about === "not_run" &&
      (problem?.why === "passed" || hasProposed(db, routineId, slot))
    if (problem !== undefined && !had) return problem
    if (about === "result" && !held.routine.alert)
      return refused("stopped", "the routine now shows its result quietly")
    if (about === "more" && held.routine.when.type === "time")
      return refused("invalid", "only mail and bills can be too many")
    const lately = db
      .prepare(
        "SELECT slot FROM routine_alerts WHERE routine_id = ? AND about = ? AND at > ? AND at <= ?"
      )
      .all(
        routineId,
        about,
        new Date(now.getTime() - DAY_MS).toISOString(),
        now.toISOString()
      )
    if (about === "more" && lately.length > 0)
      return { ok: true as const, fresh: false }
    if (
      lately.filter((sent) => sent["slot"] !== slot).length >= EVENT_RUNS_A_DAY
    )
      return refused("limit", "the routine alerted too often in a day")
    // The same mail or bill can be the one too many on another day as well.
    const { changes } = db
      .prepare(
        `INSERT INTO routine_alerts (routine_id, slot, about, at) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET at = excluded.at WHERE about = 'more'`
      )
      .run(routineId, slot, about, now.toISOString())
    return { ok: true as const, fresh: Number(changes) === 1 }
  })
  if (!sends.ok) return sends
  if (sends.fresh)
    void gate.notifyRoutine?.(about).catch(() => {
      // The run is on its card either way; an alert that cannot be sent changes nothing.
    })
  return { ok: true }
}
