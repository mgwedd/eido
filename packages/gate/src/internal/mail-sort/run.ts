import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import type { DatabaseSync } from "node:sqlite"
import { errorFields } from "@eido/schemas"
import type {
  GateMailSortSenders,
  GateMailSortStatus,
  Intent,
  MailSortChange,
} from "@eido/schemas"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { ControlStateError } from "../control-checkpoint"
import {
  auditEvent,
  hasSignedApproval,
  pinnedWrite,
  readIntent,
  recorded,
  verifiedIntent,
} from "../execution-record"
import type { Direction, ExecutionResult } from "../execution-record"
import type { Log } from "../http"
import { atomically } from "../transaction"
import { listIntact, listMismatch, listSenders, readList } from "./lists"
import type { GroupSenders, SortIntent, SortMessage } from "./lists"
import {
  countGroups,
  hasItems,
  itemRows,
  prune,
  readRun,
  settleClaimed,
  sumCounts,
  undoOffer,
  writeItem,
} from "./runs"
import type { GroupCounts, RunRow } from "./runs"
import { MailSortRefused, MailSortUnreachable } from "./types"
import type {
  MailSorter,
  SortBefore,
  SortItem,
  SortOutcome,
  SortUndoItem,
} from "./types"

// Runs an approved `email.sort`, and its undo, in chunks. What keeps it exact:
//
// - The messages come from the list whose hash the owner signed, read once and hashed again before
//   every chunk. The database only says how far each place on that list is.
// - The approval, the stored intent and the connector's pin are checked before every chunk and once
//   more in the transaction that writes down what is about to change.
// - Before a change, each message's state is written as `claimed`; after it, as `done`. After a
//   crash the claimed ones are asked about again, so nothing is lost and Undo knows what was there.
//   An undo writes `undo_aside` before it takes a message out of the inbox to put it back there.
// - One job per connector at a time. No transaction is open while a mailbox is waited for.
// - A run belongs to one gate process, by the id in its row. One that lost it writes nothing more.

const FIRST_WAIT_MS = 5_000
const LONGEST_WAIT_MS = 5 * 60_000
/** A mailbox may ask for a longer pause than the gate's own, up to this. */
const LONGEST_ASKED_MS = 60 * 60_000
const PRUNE_EVERY_MS = 60 * 60_000
const CLOSE_WAIT_MS = 5_000
/** The most senders a status names per group, and a page of them (the schemas' `maxItems`). */
const STATUS_SENDERS = 50
const SENDERS_PAGE = 100

export type MailSortOptions = {
  db: DatabaseSync
  sorters: readonly MailSorter[]
  now?: () => Date
  /** Resolves after `ms`, or at once when `signal` aborts. Tests pass their own. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Closes an open breaker when its read is due, before a try after a pause. */
  recheck?: (intentId: string) => Promise<void>
  log?: Log
}

export type StatusResult =
  | { ok: true; status: GateMailSortStatus }
  | { ok: false; code: "not_found" | "hash_mismatch" }

export type SendersResult =
  | { ok: true; page: GateMailSortSenders }
  | { ok: false; code: "not_found" | "hash_mismatch" | "no_page" }

export type UndoStart =
  { ok: true; done: Promise<ExecutionResult> } | { ok: false; code: string }

export type MailSorts = {
  /** Runs an approved batch to its end, or joins the run that is under way. Never rejects. */
  execute(id: string): Promise<ExecutionResult>
  /** Puts back what a finished batch changed: all of it, or one group. */
  undo(id: string, group?: number): UndoStart
  /** Ends a run after the chunk it is in; the rest stays in the inbox. */
  stop(id: string): boolean
  status(id: string): StatusResult
  /** Who a group's mail is from, a page at a time, so the owner can check every sender. */
  senders(id: string, group: number, offset: number): SendersResult
  /** Whether Undo has something to do for a batch that ended. */
  undoable(id: string): boolean
  /**
   * Goes on with everything a stopped gate left behind. `run` starts a batch, so that the caller
   * learns how it ends. Safe to call again: what is under way is left alone.
   */
  resume(run?: (id: string) => Promise<unknown>): void
  close(): Promise<void>
}

type Group = { change: MailSortChange; from: number; to: number }

/** What a job works from: read from the signed payload and its list, and checked against both. */
type Work = {
  hash: string
  listSha256: string
  connector: string
  sorter: MailSorter
  groups: Group[]
  messages: SortMessage[]
}

type Job = Work & {
  id: string
  direction: Direction
  started: boolean
  wake: AbortController
  delay: number
  /** Messages refused one after another, with none taken between them. */
  refused: number
}

/** The job is over: the owner stopped it (no code), or what allows it is gone. */
class JobEnds extends Error {
  readonly code: string | null
  constructor(code: string | null) {
    super("the mail sort job ends")
    this.code = code
  }
}

/** The gate is stopping, or another process has the run; this one writes nothing more. */
class JobLost extends Error {}

type Look = "go" | "wait" | { end: string | null }

const errorOf = (code: string): { ok: false; code: string } => ({
  ok: false,
  code,
})

const pause = async (ms: number, signal: AbortSignal): Promise<void> => {
  await sleep(ms, undefined, { signal, ref: false }).catch(() => undefined)
}

export function createMailSorts(options: MailSortOptions): MailSorts {
  const { db } = options
  const now = options.now ?? (() => new Date())
  const wait = options.wait ?? pause
  const runner = randomUUID()
  const sorters = new Map(options.sorters.map((s) => [s.connector, s]))
  const jobs = new Map<string, { job: Job; done: Promise<ExecutionResult> }>()
  const turns = new Map<string, Promise<unknown>>()
  let closed = false
  let pruning: NodeJS.Timeout | undefined

  /** The stored batch, when it still is what was proposed. */
  const sortIntent = (
    id: string
  ): { intent: SortIntent; hash: string } | undefined => {
    const stored = readIntent(db, id)
    const intent = stored === undefined ? undefined : verifiedIntent(stored)
    return stored !== undefined && intent?.kind === "email.sort"
      ? { intent, hash: stored.hash }
      : undefined
  }

  /** How many messages each group has; for a batch that cannot be read, as many as it reached. */
  const sizes = (id: string): number[] => {
    const known = sortIntent(id)
    if (known !== undefined)
      return known.intent.args.groups.map((group) => group.count)
    const row = db
      .prepare(
        "SELECT COALESCE(MAX(n) + 1, 0) AS size FROM mail_sort_items WHERE intent_id = ?"
      )
      .get(id)
    return [Number(row?.["size"])]
  }

  const countsOf = (id: string, run: RunRow): GroupCounts[] =>
    run.counts ?? countGroups(db, id, sizes(id), run.phase !== "run")

  /** What a batch works from, or why it cannot run: its row or its list is not what was signed. */
  function workOf(
    id: string
  ): Work | { ok: false; code: "hash_mismatch" | "unknown_writer" } {
    const known = sortIntent(id)
    if (known === undefined) return { ok: false, code: "hash_mismatch" }
    const { args, connector } = known.intent
    const list = readList(db, args.listSha256)
    if (list === undefined || listMismatch(known.intent, list) !== undefined)
      return { ok: false, code: "hash_mismatch" }
    const sorter = sorters.get(connector)
    if (sorter === undefined) return { ok: false, code: "unknown_writer" }
    let from = 0
    return {
      hash: known.hash,
      listSha256: args.listSha256,
      connector,
      sorter,
      messages: list.groups.flatMap((group) => group.messages),
      groups: args.groups.map((group) => {
        const at = from
        from += group.count
        return { change: group.change, from: at, to: from }
      }),
    }
  }

  /** The run's row while this process still has the job; throws `JobLost` when it does not. */
  function mine(job: Job): RunRow {
    const run = readRun(db, job.id)
    if (
      run === undefined ||
      run.runner !== runner ||
      run.phase !== (job.direction === "execute" ? "run" : "undo")
    )
      throw new JobLost()
    return run
  }

  /** Whether the connector is on and pinned to sort mail, and its mailbox seemed to be there. */
  function connected(intent: Intent, connector: string): Look {
    try {
      const target = pinnedWrite(db, intent)
      if (target?.connector !== connector)
        return { end: "connector_unavailable" }
      return target.open ? "wait" : "go"
    } catch (error) {
      // The signed settings cannot be checked while the keychain is locked; that passes.
      return error instanceof ControlStateError
        ? "wait"
        : { end: "connector_unavailable" }
    }
  }

  /** Whether the job may touch the mailbox now. Everything is read again, nothing is remembered. */
  function look(job: Job): Look {
    const run = mine(job)
    // What was claimed may be half done, so that chunk is finished even after a stop.
    if (
      job.direction === "execute" &&
      run.stop &&
      !hasItems(db, job.id, "claimed")
    )
      return { end: null }
    const stored = readIntent(db, job.id)
    const intent = stored === undefined ? undefined : verifiedIntent(stored)
    if (
      stored === undefined ||
      intent === undefined ||
      stored.hash !== job.hash
    )
      return { end: "hash_mismatch" }
    // An undo needs no new signature, as for every other kind that can be undone.
    if (job.direction === "execute") {
      if (stored.state !== "approved" || stored.tier !== "approval")
        return { end: "invalid_state" }
      if (!hasSignedApproval(db, job.id, stored.hash))
        return { end: "missing_approval" }
    }
    return connected(intent, job.connector)
  }

  /** Waits before the next try: 5 seconds, doubling to 5 minutes, or what the mailbox asked for. */
  async function hold(job: Job, error?: unknown): Promise<void> {
    if (!closed) {
      mine(job)
      db.prepare(
        "UPDATE mail_sort_runs SET paused = 1 WHERE intent_id = ?"
      ).run(job.id)
    }
    // A session that failed is not used again.
    await job.sorter.close().catch(() => undefined)
    const asked =
      error instanceof MailSortUnreachable
        ? Math.min(error.retryAfterMs, LONGEST_ASKED_MS)
        : 0
    const ms = Math.max(job.delay, asked)
    job.delay = Math.min(job.delay * 2, LONGEST_WAIT_MS)
    await rest(job, ms)
    if (closed) throw new JobLost()
    await options.recheck?.(job.id)
  }

  /** Waits, unless the gate stops or the owner stopped the run meanwhile. */
  async function rest(job: Job, ms: number): Promise<void> {
    if (!closed) await wait(ms, job.wake.signal)
    if (job.wake.signal.aborted) job.wake = new AbortController()
  }

  /** Resolves once the job may go on; throws `JobEnds` when it may not. */
  async function ready(job: Job): Promise<void> {
    for (;;) {
      if (closed) throw new JobLost()
      const seen = look(job)
      if (seen === "go") {
        if (listIntact(db, job.listSha256)) return
        throw new JobEnds("hash_mismatch")
      }
      if (seen !== "wait") throw new JobEnds(seen.end)
      await hold(job)
    }
  }

  /** The mailbox answered: the pause is over, and the next one starts short again. */
  function answered(job: Job): void {
    job.delay = FIRST_WAIT_MS
    db.prepare(
      "UPDATE mail_sort_runs SET paused = 0 WHERE intent_id = ? AND paused = 1"
    ).run(job.id)
  }

  /**
   * Takes some places of the list through `attempt` until each is settled. A mailbox that cannot
   * be reached is waited for. One that refuses is asked a second time, which reads back what the
   * first try did, and then in halves, down to the single messages it refuses.
   */
  async function settle(
    job: Job,
    places: readonly number[],
    attempt: (places: readonly number[]) => Promise<void>,
    refuse: (place: number, refusal: MailSortRefused) => void
  ): Promise<void> {
    const pieces = [{ places, asked: false }]
    for (let piece = pieces.pop(); piece !== undefined; piece = pieces.pop()) {
      await ready(job)
      try {
        await attempt(piece.places)
      } catch (error) {
        if (error instanceof JobEnds || error instanceof JobLost) throw error
        if (!(error instanceof MailSortRefused)) {
          options.log?.("mail_sort.waiting", {
            target: job.id,
            ...errorFields(error),
          })
          await hold(job, error)
          pieces.push(piece)
          continue
        }
        const [first] = piece.places
        if (!piece.asked) pieces.push({ places: piece.places, asked: true })
        else if (piece.places.length > 1) {
          const half = Math.ceil(piece.places.length / 2)
          pieces.push(
            { places: piece.places.slice(half), asked: true },
            { places: piece.places.slice(0, half), asked: true }
          )
        } else if (first !== undefined) {
          atomically(db, () => {
            mine(job)
            refuse(first, error)
            answered(job)
          })
        }
      }
    }
  }

  /** The messages at some places that still have to be changed, as the sorter takes them. */
  function toChange(
    job: Job,
    places: readonly number[]
  ): { place: number; item: SortItem }[] {
    const [first] = places
    const last = places.at(-1)
    if (first === undefined || last === undefined) return []
    const rows = itemRows(db, job.id, first, last + 1)
    const { stop } = mine(job)
    return places.flatMap((place) => {
      const row = rows.get(place)
      const message = job.messages[place]
      if (message === undefined || (row === undefined && stop)) return []
      if (row !== undefined && row.state !== "claimed") return []
      return [
        {
          place,
          item: {
            id: message.id,
            from: message.from,
            ...(message.uid === undefined ? {} : { uid: message.uid }),
            ...(message.starred === undefined
              ? {}
              : { starred: message.starred }),
            // A claim that cannot be read counts for nothing: the message is looked at afresh, and
            // is left alone unless it still is in the inbox.
            ...(row?.before === undefined ? {} : { claimed: row.before }),
          },
        },
      ]
    })
  }

  /** One call to the sorter: write down what is about to change, change it, write down how it went. */
  async function change(
    job: Job,
    group: Group,
    places: readonly number[]
  ): Promise<void> {
    const todo = toChange(job, places)
    if (todo.length === 0) return
    const placeOf = new Map(todo.map(({ place, item }) => [item.id, place]))
    const before = new Map<string, SortBefore>()
    for (const { item } of todo)
      if (item.claimed !== undefined) before.set(item.id, item.claimed)
    let refusal: Look = "go"
    const journal = (states: ReadonlyMap<string, SortBefore>) =>
      atomically(db, () => {
        // Reading the messages took a while; what allowed the change may be gone since.
        refusal = look(job)
        if (refusal !== "go") throw new Error("the change may not go on")
        for (const [id, state] of states) {
          const place = placeOf.get(id)
          if (place === undefined || before.has(id)) continue
          before.set(id, state)
          writeItem(db, job.id, place, "claimed", state)
        }
      })
    let outcomes: SortOutcome[]
    try {
      outcomes = await job.sorter.apply(
        todo.map(({ item }) => item),
        group.change,
        journal
      )
    } catch (error) {
      throw denied(refusal) ?? error
    }
    // Written down even when `journal` said no: what the sorter says it did is what Undo needs.
    const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]))
    atomically(db, () => {
      mine(job)
      answered(job)
      for (const { place, item } of todo) {
        const outcome = byId.get(item.id)
        if (outcome === undefined) continue
        if (outcome.done) {
          job.refused = 0
          const kept = before.get(item.id) ?? outcome.before
          writeItem(db, job.id, place, "done", kept)
        } else {
          if (outcome.reason === "refused") job.refused++
          writeItem(db, job.id, place, "skipped", undefined, outcome.reason)
        }
      }
    })
    const stopped = denied(refusal)
    if (stopped !== undefined) throw stopped
    if (todo.some(({ item }) => !byId.has(item.id)))
      throw new MailSortUnreachable("no answer for some of the messages")
  }

  /** Makes the group's label and folder. False when the mailbox will not have them. */
  async function prepared(job: Job, group: Group): Promise<boolean> {
    for (;;) {
      await ready(job)
      try {
        await job.sorter.prepare(group.change)
        return true
      } catch (error) {
        if (error instanceof MailSortRefused) return false
        await hold(job, error)
      }
    }
  }

  /** Leaves what is left of a group in the inbox: the mailbox refuses this change altogether. */
  function refuseRest(job: Job, group: Group): void {
    atomically(db, () => {
      mine(job)
      const rows = itemRows(db, job.id, group.from, group.to)
      for (let place = group.from; place < group.to; place++) {
        const row = rows.get(place)
        // A claimed one was let through before the refusal, so it may have been changed.
        if (row?.state === "claimed")
          writeItem(db, job.id, place, "done", row.before)
        else if (row === undefined)
          writeItem(db, job.id, place, "skipped", undefined, "refused")
      }
    })
  }

  function* chunks(job: Job, group: Group): Generator<number[]> {
    for (let at = group.from; at < group.to; at += job.sorter.chunk)
      yield Array.from(
        { length: Math.min(job.sorter.chunk, group.to - at) },
        (_, index) => at + index
      )
  }

  /** One pass over the list; it takes up wherever the rows say the last one ended. */
  async function clear(job: Job): Promise<void> {
    for (const group of job.groups) {
      job.refused = 0
      let made = false
      for (const places of chunks(job, group)) {
        if (toChange(job, places).length === 0) continue
        if (!made && !(await prepared(job, group))) {
          refuseRest(job, group)
          break
        }
        made = true
        await settle(
          job,
          places,
          (some) => change(job, group, some),
          (place, { partly }) => {
            job.refused++
            const part = partly.get(job.messages[place]?.id ?? "")
            writeItem(db, job.id, place, "skipped", part, "refused")
          }
        )
        if (job.refused >= job.sorter.chunk) {
          refuseRest(job, group)
          break
        }
      }
    }
  }

  /** The groups an undo was asked for that still have a message to put back. */
  function groupsToUndo(job: Job, asked: number): Group[] {
    const counts = countGroups(
      db,
      job.id,
      job.groups.map((group) => group.to - group.from),
      true
    )
    return job.groups.filter(
      (_, index) =>
        (asked & (1 << index)) !== 0 && (counts[index]?.open ?? 0) > 0
    )
  }

  async function putBackSome(
    job: Job,
    group: Group,
    places: readonly number[]
  ): Promise<void> {
    const [first] = places
    const last = places.at(-1)
    if (first === undefined || last === undefined) return
    const todo: { place: number; item: SortUndoItem }[] = []
    atomically(db, () => {
      const ends = denied(look(job))
      if (ends !== undefined) throw ends
      const rows = itemRows(db, job.id, first, last + 1)
      for (const place of places) {
        const row = rows.get(place)
        const message = job.messages[place]
        if (
          message === undefined ||
          row === undefined ||
          (row.state !== "done" && row.state !== "undo_aside" && !row.partly)
        )
          continue
        if (row.before === undefined) {
          // What the message was before cannot be read, so nothing may be put back.
          writeItem(db, job.id, place, "undo_skipped", undefined, "refused")
          continue
        }
        todo.push({
          place,
          item: {
            id: message.id,
            from: message.from,
            before: row.before,
            ...(row.state === "undo_aside" ? { aside: true } : {}),
          },
        })
      }
    })
    if (todo.length === 0) return
    let refusal: Look = "go"
    const journal = (aside: readonly string[]) =>
      atomically(db, () => {
        refusal = look(job)
        if (refusal !== "go") throw new Error("the undo may not go on")
        const ids = new Set(aside)
        for (const { place, item } of todo)
          if (ids.has(item.id))
            writeItem(db, job.id, place, "undo_aside", item.before)
      })
    let outcomes: SortOutcome[]
    try {
      outcomes = await job.sorter.undo(
        todo.map(({ item }) => item),
        group.change,
        journal
      )
    } catch (error) {
      throw denied(refusal) ?? error
    }
    const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]))
    atomically(db, () => {
      mine(job)
      answered(job)
      for (const { place, item } of todo) {
        const outcome = byId.get(item.id)
        if (outcome === undefined) continue
        if (outcome.done) writeItem(db, job.id, place, "undone", item.before)
        else
          writeItem(
            db,
            job.id,
            place,
            "undo_skipped",
            item.before,
            outcome.reason
          )
      }
    })
    if (todo.some(({ item }) => !byId.has(item.id)))
      throw new MailSortUnreachable("no answer for some of the messages")
  }

  async function putBack(job: Job): Promise<void> {
    // Another group may be asked for while this one is put back.
    for (;;) {
      const [group] = groupsToUndo(job, mine(job).undoGroups)
      if (group === undefined) return
      for (const places of chunks(job, group))
        await settle(
          job,
          places,
          (some) => putBackSome(job, group, some),
          (place) => {
            writeItem(db, job.id, place, "undo_skipped", undefined, "refused")
          }
        )
    }
  }

  /** What the owner's Activity and the executor's callers are told of a run: counts only. */
  const resultOf = (id: string): ExecutionResult => {
    try {
      const value = recorded(db, id, "execute")?.value
      return value === undefined
        ? errorOf("invalid_state")
        : { ok: true, ...value }
    } catch {
      return errorOf("record_mismatch")
    }
  }

  /** Ends a run and records it. `code`: what ended it, when it was not the last message or the owner. */
  function finishRun(id: string, code: string | null): ExecutionResult {
    return atomically(db, () => {
      // Whether a claimed message was changed is not known; counted as done, Undo looks at it.
      settleClaimed(db, id)
      const { done, skipped } = sumCounts(countGroups(db, id, sizes(id), true))
      db.prepare(
        "UPDATE mail_sort_runs SET phase = 'ended', paused = 0, ended_at = ? WHERE intent_id = ?"
      ).run(now().toISOString(), id)
      const state = readIntent(db, id)?.state
      const failure =
        code ??
        (done === 0 && (skipped.refused ?? 0) > 0 ? "mailbox_refused" : null)
      if (failure === "hash_mismatch" && done > 0)
        auditEvent(db, id, "alert.hash_mismatch", { reason: failure })
      if (state !== "approved" || (done === 0 && failure !== null)) {
        const reason = failure ?? "invalid_state"
        const failed = state === "approved"
        auditEvent(
          db,
          id,
          reason === "hash_mismatch"
            ? "alert.hash_mismatch"
            : `execute.failed.${reason}`,
          { reason, done, skipped },
          state === undefined
            ? undefined
            : { from: state, to: failed ? "failed" : state, reason }
        )
        if (failed)
          db.prepare("UPDATE intents SET state = 'failed' WHERE id = ?").run(id)
        return errorOf(reason)
      }
      const result = {
        done,
        skipped,
        ...(code === null ? {} : { ended: code }),
      }
      const seq = auditEvent(
        db,
        id,
        "execute",
        { upstream_ref: null, result, inverse: null },
        { from: state, to: "executed", reason: null }
      )
      db.prepare(
        "INSERT INTO executions(intent_id,upstream_ref,result,inverse_op,audit_seq) VALUES (?,NULL,?,NULL,?)"
      ).run(id, canonicalize(result), seq)
      db.prepare("UPDATE intents SET state = 'executed' WHERE id = ?").run(id)
      return { ok: true, upstreamRef: null, result }
    })
  }

  /** Ends an undo and records it. What it did not get to can still be undone. */
  function finishUndo(id: string, code: string | null): ExecutionResult {
    return atomically(db, () => {
      const { undone, open } = sumCounts(countGroups(db, id, sizes(id), true))
      db.prepare(
        "UPDATE mail_sort_runs SET phase = 'ended', paused = 0, undo_groups = 0 WHERE intent_id = ?"
      ).run(id)
      if (code !== null) {
        auditEvent(
          db,
          id,
          code === "hash_mismatch"
            ? "alert.hash_mismatch"
            : `undo.refused.${code}`,
          { reason: code, undone }
        )
        return errorOf(code)
      }
      const state = readIntent(db, id)?.state
      const result = { undone }
      const seq = auditEvent(
        db,
        id,
        "undo",
        { upstream_ref: null, result, inverse: null },
        state === undefined
          ? undefined
          : { from: state, to: state, reason: "undone" }
      )
      // The whole batch is undone, which Activity shows on its row.
      if (undone > 0 && open === 0)
        db.prepare(
          `INSERT OR IGNORE INTO execution_undos(intent_id,upstream_ref,result,audit_seq)
           SELECT intent_id, NULL, ?, ? FROM executions WHERE intent_id = ?`
        ).run(canonicalize(result), seq, id)
      return undone > 0
        ? { ok: true, upstreamRef: null, result }
        : errorOf("nothing_to_undo")
    })
  }

  /** Works a job to its end. Whatever goes wrong, the rows say where to go on. */
  async function work(job: Job): Promise<ExecutionResult> {
    job.started = true
    const execute = job.direction === "execute"
    if (execute && readRun(db, job.id)?.phase === "ended")
      // Stopped while it waited its turn.
      return resultOf(job.id)
    for (;;) {
      try {
        let code: string | null = null
        try {
          await (execute ? clear(job) : putBack(job))
        } catch (error) {
          if (!(error instanceof JobEnds)) throw error
          code = error.code
        }
        const ended = atomically(db, () => {
          const { undoGroups } = mine(job)
          if (execute) return finishRun(job.id, code)
          // Another group was asked for just now.
          return code === null && groupsToUndo(job, undoGroups).length > 0
            ? undefined
            : finishUndo(job.id, code)
        })
        if (ended !== undefined) return ended
      } catch (error) {
        if (closed || error instanceof JobLost)
          return errorOf("outcome_unresolved")
        options.log?.("mail_sort.failed", {
          target: job.id,
          ...errorFields(error),
        })
        await rest(job, LONGEST_WAIT_MS)
      }
    }
  }

  /** Queues a job behind the others of its connector. */
  function launch(
    id: string,
    direction: Direction,
    from: Work
  ): Promise<ExecutionResult> {
    const job: Job = {
      ...from,
      id,
      direction,
      started: false,
      wake: new AbortController(),
      delay: FIRST_WAIT_MS,
      refused: 0,
    }
    const turn = turns.get(from.connector) ?? Promise.resolve()
    const done = turn
      .then(() => work(job))
      .catch(() => errorOf("outcome_unresolved"))
      .finally(async () => {
        if (jobs.get(id)?.job === job) jobs.delete(id)
        await job.sorter.close().catch(() => undefined)
      })
    turns.set(from.connector, done)
    jobs.set(id, { job, done })
    return done
  }

  function refuse(
    id: string,
    direction: Direction,
    code: string
  ): { ok: false; code: string } {
    auditEvent(db, id, `${direction}.refused.${code}`, { reason: code })
    return errorOf(code)
  }

  /** The checks before a run starts, and its row. Returns what to work on, or how it already ended. */
  function begin(id: string): Work | ExecutionResult {
    const run = readRun(db, id)
    const stored = readIntent(db, id)
    if (stored === undefined) return refuse(id, "execute", "not_found")
    if (run !== undefined && run.phase !== "run") {
      const before = resultOf(id)
      if (!before.ok) return refuse(id, "execute", before.code)
      auditEvent(db, id, "execute.replayed", {
        result_hash: payloadHash(before.result),
      })
      return before
    }
    if (run !== undefined) {
      // Left behind by a gate that stopped, or taken over from one that still runs.
      const from = workOf(id)
      if ("ok" in from) return finishRun(id, from.code)
      db.prepare(
        "UPDATE mail_sort_runs SET runner = ? WHERE intent_id = ?"
      ).run(runner, id)
      return from
    }
    if (stored.state !== "approved" || stored.tier !== "approval")
      return refuse(id, "execute", "invalid_state")
    const intent = sortIntent(id)?.intent
    const from = workOf(id)
    if (intent === undefined || ("ok" in from && from.code === "hash_mismatch"))
      return failStart(id, stored.state)
    if (!hasSignedApproval(db, id, stored.hash))
      return refuse(id, "execute", "missing_approval")
    // Refused rather than put off: the owner is there, and can run it again when it is back.
    if (connected(intent, intent.connector) !== "go")
      return refuse(id, "execute", "connector_unavailable")
    if ("ok" in from) return refuse(id, "execute", from.code)
    db.prepare(
      "INSERT INTO mail_sort_runs (intent_id, phase, runner, started_at) VALUES (?, 'run', ?, ?)"
    ).run(id, runner, now().toISOString())
    auditEvent(db, id, "execute.started", {
      request_hash: stored.hash,
      count: from.messages.length,
    })
    return from
  }

  /** The stored batch, or its list, is not what was signed. Nothing was touched. */
  function failStart(id: string, state: string): ExecutionResult {
    auditEvent(
      db,
      id,
      "alert.hash_mismatch",
      { reason: "hash_mismatch" },
      { from: state, to: "failed", reason: "hash_mismatch" }
    )
    db.prepare("UPDATE intents SET state = 'failed' WHERE id = ?").run(id)
    return errorOf("hash_mismatch")
  }

  const execute = (id: string): Promise<ExecutionResult> => {
    const running = jobs.get(id)
    if (running !== undefined && running.job.direction === "execute")
      return running.done
    if (closed) return Promise.resolve(errorOf("outcome_unresolved"))
    const from = atomically(db, () => begin(id))
    return "ok" in from ? Promise.resolve(from) : launch(id, "execute", from)
  }

  function undo(id: string, group?: number): UndoStart {
    if (closed) return errorOf("outcome_unresolved")
    const started = atomically(db, (): Work | { ok: false; code: string } => {
      const run = readRun(db, id)
      if (readIntent(db, id) === undefined)
        return refuse(id, "undo", "not_found")
      if (run === undefined || run.phase === "run")
        return refuse(id, "undo", "undo_not_allowed")
      if (run.counts !== null) return refuse(id, "undo", "nothing_to_undo")
      const from = workOf(id)
      if ("ok" in from) return refuse(id, "undo", from.code)
      const intent = sortIntent(id)?.intent
      if (
        intent === undefined ||
        typeof connected(intent, from.connector) === "object"
      )
        return refuse(id, "undo", "connector_unavailable")
      const counts = countGroups(
        db,
        id,
        from.groups.map((each) => each.to - each.from),
        true
      )
      const asked = counts.reduce(
        (bits, each, index) =>
          each.open > 0 && (group === undefined || group === index)
            ? bits | (1 << index)
            : bits,
        0
      )
      const late =
        run.phase === "ended" &&
        undoOffer(run, sumCounts(counts), now()) === null
      if (asked === 0 || late) return refuse(id, "undo", "nothing_to_undo")
      if (run.phase === "ended" || (run.undoGroups & asked) !== asked)
        auditEvent(db, id, "undo.started", {
          count: counts.reduce(
            (sum, each, index) =>
              (asked & (1 << index)) === 0 ? sum : sum + each.open,
            0
          ),
        })
      db.prepare(
        "UPDATE mail_sort_runs SET phase = 'undo', runner = ?, undo_groups = undo_groups | ? WHERE intent_id = ?"
      ).run(runner, asked, id)
      return from
    })
    if ("ok" in started) return started
    const running = jobs.get(id)
    return {
      ok: true,
      done:
        running !== undefined && running.job.direction === "undo"
          ? running.done
          : launch(id, "undo", started),
    }
  }

  /** Goes on with an undo that a stopped gate left behind. */
  function continueUndo(id: string): void {
    const from = atomically(db, () => {
      const known = workOf(id)
      if ("ok" in known) finishUndo(id, known.code)
      else
        db.prepare(
          "UPDATE mail_sort_runs SET runner = ? WHERE intent_id = ?"
        ).run(runner, id)
      return known
    })
    if (!("ok" in from)) void launch(id, "undo", from)
  }

  function stop(id: string): boolean {
    const running = jobs.get(id)
    return atomically(db, () => {
      const run = readRun(db, id)
      if (run?.phase !== "run") return false
      if (!run.stop) {
        db.prepare(
          "UPDATE mail_sort_runs SET stop = 1 WHERE intent_id = ?"
        ).run(id)
        append(db, {
          actor: "owner",
          action: "mail.sort.stopped",
          target: id,
          detailHash: payloadHash({ stopped: true }),
        })
      }
      if (
        running !== undefined &&
        !running.job.started &&
        run.runner === runner &&
        !hasItems(db, id, "claimed")
      )
        finishRun(id, null)
      // A run that waits for the mailbox looks again now.
      else running?.job.wake.abort()
      return true
    })
  }

  /** A batch with who its list is from, as far as that is still kept; or why nothing is said of it. */
  function listed(id: string):
    | {
        ok: true
        intent: SortIntent
        state: string
        run: RunRow | undefined
        from: GroupSenders[] | undefined
      }
    | { ok: false; code: "not_found" | "hash_mismatch" } {
    const stored = readIntent(db, id)
    if (stored?.kind !== "email.sort") return { ok: false, code: "not_found" }
    const intent = sortIntent(id)?.intent
    if (intent === undefined) return { ok: false, code: "hash_mismatch" }
    const run = readRun(db, id)
    const from = listSenders(db, intent.args.listSha256)
    // The owner is about to sign it, or it is under way: say nothing rather than less.
    if (from === undefined && (run === undefined || run.phase !== "ended")) {
      if (stored.state === "pending" || stored.state === "approved")
        return { ok: false, code: "hash_mismatch" }
    }
    return { ok: true, intent, state: stored.state, run, from }
  }

  function senders(id: string, group: number, offset: number): SendersResult {
    const known = listed(id)
    if (!known.ok) return known
    const all = known.from?.[group]?.senders ?? []
    if (
      group >= known.intent.args.groups.length ||
      (offset > 0 && offset >= all.length)
    )
      return { ok: false, code: "no_page" }
    const end = offset + SENDERS_PAGE
    return {
      ok: true,
      page: {
        senders: all.slice(offset, end),
        next: end < all.length ? end : null,
      },
    }
  }

  function status(id: string): StatusResult {
    const known = listed(id)
    if (!known.ok) return known
    const { run, from } = known
    const { args, connector } = known.intent
    const counts = run === undefined ? [] : countsOf(id, run)
    const sum = sumCounts(counts)
    return {
      ok: true,
      status: {
        intentId: id,
        connector,
        state: stateOf(known.state, run, sum),
        total: args.count,
        done: sum.done,
        undone: sum.undone,
        skipped: skippedList(sum),
        groups: args.groups.map((group, index) => ({
          name: group.name,
          change: group.change,
          count: group.count,
          done: counts[index]?.done ?? 0,
          undone: counts[index]?.undone ?? 0,
          senders: from?.[index]?.senders.slice(0, STATUS_SENDERS) ?? [],
          senderCount: from?.[index]?.senders.length ?? 0,
          starred: from?.[index]?.starred ?? 0,
        })),
        undoUntil: run === undefined ? null : undoOffer(run, sum, now()),
      },
    }
  }

  function undoable(id: string): boolean {
    const run = readRun(db, id)
    return (
      run !== undefined &&
      undoOffer(run, sumCounts(countsOf(id, run)), now()) !== null
    )
  }

  function resume(run: (id: string) => Promise<unknown> = execute): void {
    if (closed) return
    const tidy = () => prune(db, sizes, now())
    if (pruning === undefined) {
      tidy()
      pruning = setInterval(tidy, PRUNE_EVERY_MS)
      pruning.unref()
    }
    const left = db
      .prepare(
        "SELECT intent_id, phase FROM mail_sort_runs WHERE phase != 'ended' ORDER BY started_at, rowid"
      )
      .all()
    // Approved, and the gate stopped before anything was tried.
    const never = db
      .prepare(
        `SELECT i.id AS intent_id, 'run' AS phase
         FROM intents i JOIN approvals p ON p.intent_id = i.id
         WHERE i.kind = 'email.sort' AND i.state = 'approved' AND p.decision = 'approved'
           AND NOT EXISTS (SELECT 1 FROM mail_sort_runs r WHERE r.intent_id = i.id)
           AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.target = i.id AND a.actor = 'executor')
         ORDER BY p.decided_at`
      )
      .all()
    for (const row of [...left, ...never]) {
      const id = String(row["intent_id"])
      if (jobs.has(id)) continue
      if (row["phase"] === "undo") continueUndo(id)
      else void run(id).catch(() => undefined)
    }
  }

  async function close(): Promise<void> {
    closed = true
    clearInterval(pruning)
    const under = [...jobs.values()]
    for (const { job } of under) job.wake.abort()
    await Promise.all(
      options.sorters.map((sorter) => sorter.close().catch(() => undefined))
    )
    // A sorter that does not answer to `close` must not keep the gate from stopping.
    const giveUp = new AbortController()
    await Promise.race([
      Promise.allSettled(under.map(({ done }) => done)),
      pause(CLOSE_WAIT_MS, giveUp.signal),
    ])
    giveUp.abort()
  }

  return { execute, undo, stop, status, senders, undoable, resume, close }
}

/** What a look that does not say "go" ends or puts off, as the error `settle` acts on. */
function denied(seen: Look): Error | undefined {
  if (seen === "go") return undefined
  return seen === "wait"
    ? new MailSortUnreachable("the connector is paused")
    : new JobEnds(seen.end)
}

function stateOf(
  intentState: string,
  run: RunRow | undefined,
  sum: GroupCounts
): GateMailSortStatus["state"] {
  if (run === undefined)
    return intentState === "rejected" || intentState === "failed"
      ? intentState
      : "waiting"
  if (run.phase === "run") return run.paused ? "paused" : "running"
  if (run.phase === "undo") return "undoing"
  if (sum.undone > 0 && sum.open === 0) return "undone"
  return intentState === "failed" && sum.done === 0 ? "failed" : "done"
}

function skippedList(sum: GroupCounts): GateMailSortStatus["skipped"] {
  return (
    [
      "gone",
      "moved",
      "sender_changed",
      "starred",
      "refused",
      "stopped",
    ] as const
  ).flatMap((reason) => {
    const count = sum.skipped[reason]
    return count === undefined ? [] : [{ reason, count }]
  })
}
