import { validateGateThingsTodoItem } from "@eido/schemas"
import type {
  AccessArea,
  GateAssistantChanges,
  GateAssistantSource,
  GateAssistantSources,
  GateAssistantWorkPoll,
  GateThingsTodoItem,
} from "@eido/schemas"
import { firstReads, syncRuns } from "../connectors/sync-runs"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { writeQueueFor } from "../db/write-queue"
import { sha256Hex } from "../digest/fingerprint"
import { renewFeed } from "../index/schema"
import {
  DAY_MS,
  LOOK_DEADLINE_MS,
  MAX_ANSWER_BYTES,
  bytes,
  orNothing,
  within,
} from "./facts"
import type { Facts, FactsDeps } from "./facts"
import { changesAfter, feedId, lastChange, placeOf, todoNow } from "./feed"
import type { Backlog, ChangeArea, ChangeRow } from "./feed"
import type { AccessModel } from "./model"
import { withoutSecrets } from "./text"

// Core's answers to the gate's `changes` and `sources` jobs (#1477): what changed since a place in
// core's own list, each item once and as it is now, and how far each source has been read. As with
// a look, the gate gets facts and never content, decides on each item, and asks for the texts of
// the ones it lets through.

type Job = GateAssistantWorkPoll["jobs"][number]["job"]
export type ChangesJob = Extract<Job, { kind: "changes" }>
type From = ChangesJob["areas"][number]
type Page = GateAssistantChanges["areas"][number]
type Change = Page["items"][number]
type Window = NonNullable<Page["window"]>

const HOUR_MS = 3_600_000
/**
 * How long a job goes on after its time to judge is up, with what is known already. Reading an item
 * takes about a millisecond, so this is for a slow Mac, and the gate asks again for the rest.
 */
const LATE_MS = 1_000

/** The areas each connector's items are in, by the gate's connector name. */
const CONNECTOR_AREAS: Readonly<
  Record<string, [AccessArea, ...AccessArea[]] | undefined>
> = {
  gmail: ["email"],
  "proton-mail": ["email"],
  [MESSAGES_CONNECTOR]: ["texts"],
  simplefin: ["money"],
  drive: ["docs"],
  "proton-drive": ["docs"],
  files: ["docs"],
  things: ["todos"],
  "apple-eventkit": ["calendar"],
}

/** What the documents of a connector have as their source, where that is another name. */
const SOURCE_NAMES: Readonly<Record<string, string | undefined>> = {
  "proton-mail": "proton",
}

export interface ChangesDeps extends Pick<
  FactsDeps,
  | "db"
  | "reader"
  | "model"
  | "opensArea"
  | "textsCurrent"
  | "now"
  | "deadlineMs"
> {
  facts: Facts
  /** How often core reads each source it is set up to read, by the gate's connector name. */
  sources: () => ReadonlyMap<string, number>
  /** How long a job goes on after its time to judge is up. */
  lateMs?: number
}

/** What the areas of one job have in common. */
interface Reading {
  /** The last change when the job began. */
  last: number
  /** The gate's places are in another list, so every area starts over. */
  afresh: boolean
  room: Room
  model: () => Promise<AccessModel | undefined>
  signal: AbortSignal
  /** Aborts when there is no time left to judge. */
  deadline: AbortSignal
  /** Aborts when the answer has to go, whole or not. */
  late: AbortSignal
}

export interface Changes {
  changes: (
    job: ChangesJob,
    signal: AbortSignal
  ) => Promise<GateAssistantChanges>
  sources: () => GateAssistantSources
}

/** The room for items in one answer, shared between the areas that are still to come. */
interface Room {
  share: (areas: number) => void
  /** Whether an item has to be left out of every answer, since not even an empty one holds it. */
  never: (size: number) => boolean
  /** Takes room for an item. The first of an area may use more than the area's share. */
  take: (size: number, first: boolean) => boolean
}

function createRoom(whole: number): Room {
  let left = whole
  let shared = whole
  return {
    share: (areas) => {
      shared = Math.floor(left / areas)
    },
    never: (size) => size > whole,
    take: (size, first) => {
      if (size > (first ? left : shared)) return false
      left -= size
      shared -= size
      return true
    },
  }
}

/**
 * What an item goes by from one answer to the next, also when it is gone. The rules name it by the
 * id in its facts, which for a day of texts is that of its first one and does not last.
 */
const idOf = (area: ChangeArea, key: string): string =>
  area === "texts" || area === "money"
    ? sha256Hex(JSON.stringify([area, key]))
    : key

/** Whether an item is from `since` on. A to-do is dated by the day, and one with no date counts. */
const isFrom = (when: string | null, since: string): boolean =>
  when === null ||
  (when.length === 10
    ? when >= since.slice(0, 10)
    : Date.parse(when) >= Date.parse(since))

/** The longest notes that go to the gate, in bytes: an answer holds at least one item. */
const NOTES_MOST = 30_000

/**
 * The to-do as the gate reads it, or undefined for one stored in an older shape: the next read of
 * Things stores it anew, and it counts as changed then. The gate gives its notes to nobody here. It
 * reads them, as it does for its lists, since they can say that a word in the name is a password.
 * Too long for that, they are looked through here and stay.
 */
function todoOf(stored: unknown): GateThingsTodoItem | undefined {
  const item = validateGateThingsTodoItem(stored)
  if (!item.ok) return undefined
  const { name, notes, area, project, tags } = item.value
  if (bytes(notes) <= NOTES_MOST) return item.value
  const under = `${project ?? ""}\n${area ?? ""}`
  const whole = [
    { text: name, under },
    { text: notes, under: `${under}\n${name}` },
    ...[project ?? "", area ?? "", ...tags].map((text) => ({ text })),
  ]
  // What stands for a password can be longer than it was, and each name has a longest length.
  const safe = (text: string, title = "") =>
    withoutSecrets(text, { under: title, item: whole }).slice(0, text.length)
  return {
    ...item.value,
    name: safe(name, under),
    project: project === null ? null : safe(project),
    area: area === null ? null : safe(area),
    tags: tags.map((tag) => safe(tag)),
    notes: "",
  }
}

export function createChanges(deps: ChangesDeps): Changes {
  const { db, reader, facts } = deps
  const now = deps.now ?? Date.now
  const deadlineMs = deps.deadlineMs ?? LOOK_DEADLINE_MS
  const startedAt = now()

  /** Core has not read all of a source, or not lately. */
  function behind(
    run: { syncedAt?: string; caughtUp: boolean },
    everyMs: number
  ): boolean {
    if (!run.caughtUp || run.syncedAt === undefined) return true
    const at = Date.parse(run.syncedAt)
    // A source that is read all the time is read again as soon as core starts. One read a few times
    // a day is not, and waits for its hour.
    if (everyMs < HOUR_MS && at < startedAt) return true
    // It misses a read while it is failing, or while the Mac slept.
    return now() - at > 2 * everyMs
  }

  function sources(): GateAssistantSource[] {
    const every = deps.sources()
    return syncRuns(db).flatMap((run) => {
      const everyMs = every.get(run.connector)
      const areas = CONNECTOR_AREAS[run.connector]
      if (everyMs === undefined || areas === undefined) return []
      return [
        {
          connector: run.connector,
          areas,
          syncing:
            behind(run, everyMs) ||
            (run.connector === MESSAGES_CONNECTOR && !deps.textsCurrent()),
          ...(run.syncedAt === undefined ? {} : { lastSyncedAt: run.syncedAt }),
        },
      ]
    })
  }

  /**
   * For each of the area's sources, the last change that its first read stored, or `last` while
   * that read goes on. What a mailbox held before it was connected is no news, however late it came
   * in; what another one brings meanwhile is.
   */
  function readFirst(area: ChangeArea, last: number): Backlog["sources"] {
    return firstReads(db)
      .filter(
        ({ connector }) => CONNECTOR_AREAS[connector]?.includes(area) === true
      )
      .map(({ connector, firstSeq = last }) => ({
        source: SOURCE_NAMES[connector] ?? connector,
        upTo: firstSeq,
      }))
  }

  /** What became of one item, or undefined when there is nothing to say about it. */
  async function changeOf(
    area: ChangeArea,
    { seq, key, backlog }: ChangeRow,
    recent: string,
    job: ChangesJob,
    model: () => Promise<AccessModel | undefined>,
    signal: AbortSignal
  ): Promise<{ change: Change; report?: () => void } | undefined> {
    const id = idOf(area, key)
    const since = backlog ? recent : undefined
    const mark = backlog ? { backlog } : {}
    if (area === "todos") {
      const stored = todoNow(db, key)
      if (stored === undefined) return { change: { seq, id, gone: true } }
      const todo = todoOf(stored)
      if (todo === undefined) return undefined
      const when = todo.modificationDate ?? todo.creationDate
      return since !== undefined && !isFrom(when, since)
        ? undefined
        : { change: { seq, id, todo, ...mark } }
    }
    const place = placeOf(db, area, key)
    if (place === undefined) return { change: { seq, id, gone: true } }
    const unit = reader.read(place)
    // One that cannot name everyone on it is given to nobody, and it is not gone.
    if (
      unit === undefined ||
      (since !== undefined && !isFrom(unit.when ?? null, since))
    )
      return undefined
    const fact = await facts.judge(unit, job, true, await model(), signal)
    return {
      change: { seq, id, fact, ...mark },
      report: () => facts.report(unit, true),
    }
  }

  async function pageOf(
    from: From,
    job: ChangesJob,
    { last, afresh, room, model, signal, deadline, late }: Reading
  ): Promise<Page> {
    const { area } = from
    const starts = afresh || from.after === undefined
    const after = starts ? 0 : (from.after ?? 0)
    const since = new Date(now() - job.days * DAY_MS).toISOString()
    const window: Window | undefined = starts
      ? { upTo: last, since }
      : from.window
    const backlog: Backlog = {
      since,
      upTo: 0,
      ...window,
      sources: readFirst(area, last),
    }
    const page = (upTo: number, more: boolean, items: Change[]): Page => ({
      area,
      upTo,
      more,
      ...(window === undefined ? {} : { window }),
      items,
    })
    // The gate asks only about what is open. A mistake there must not get the owner's items, and
    // the place stays where it was.
    if (!deps.opensArea(area)) return page(after, false, [])

    const items: Change[] = []
    let upTo = after
    /** Puts the item in the answer; false when there is no room for it. */
    const add = async (row: ChangeRow): Promise<boolean> => {
      // Reading an item is synchronous: let the API answer in between.
      await new Promise<void>((resolve) => setImmediate(resolve))
      signal.throwIfAborted()
      const found = await changeOf(
        area,
        row,
        backlog.since,
        job,
        model,
        deadline
      )
      const size = found === undefined ? 0 : bytes(found.change) + 1
      if (found === undefined || room.never(size)) return true
      if (!room.take(size, items.length === 0)) return false
      items.push(found.change)
      found.report?.()
      return true
    }
    if (from.again !== undefined && !starts) {
      const { again } = from
      const rows = new Map(
        changesAfter(db, area, 0, last, again.length, backlog, again).map(
          (row) => [row.seq, row]
        )
      )
      let looked = 0
      for (const seq of again) {
        if (items.length === job.limit || late.aborted) break
        const row = rows.get(seq)
        if (row !== undefined && !(await add(row))) break
        looked += 1
      }
      return { ...page(after, true, items), again: looked }
    }
    if (late.aborted)
      return page(
        after,
        changesAfter(db, area, after, last, 1, backlog).length > 0,
        items
      )
    for (;;) {
      const wanted = job.limit - items.length + 1
      const rows = changesAfter(db, area, upTo, last, wanted, backlog)
      for (const row of rows) {
        if (items.length === job.limit || (late.aborted && upTo > after))
          return page(upTo, true, items)
        if (!(await add(row))) return page(upTo, true, items)
        upTo = row.seq
      }
      // Nothing of this area is left up to the last change, whatever that was.
      if (rows.length < wanted) return page(last, false, items)
    }
  }

  return {
    sources: () => ({ sources: sources() }),
    changes: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        facts.forget()
        // Read before the changes, so no source is called caught up for what came in after them.
        const read = sources()
        const last = lastChange(db)
        const known = job.feed === feedId(db)
        const ahead = known && job.areas.some(({ after = 0 }) => after > last)
        const feed = ahead
          ? await writeQueueFor(db).run(() => renewFeed(db))
          : feedId(db)
        let asked: Promise<AccessModel | undefined> | undefined
        const model = () => (asked ??= orNothing(deps.model(), deadline))
        const areas: Page[] = []
        const room = createRoom(
          MAX_ANSWER_BYTES - bytes({ feed, areas: [], sources: read })
        )
        const late = AbortSignal.timeout(deadlineMs + (deps.lateMs ?? LATE_MS))
        const reading: Reading = {
          last,
          afresh: !known || ahead,
          room,
          model,
          signal,
          deadline,
          late,
        }
        for (const [i, from] of job.areas.entries()) {
          room.share(job.areas.length - i)
          // Texts may still be of a conversation the owner has closed. Left out, they keep their place.
          const held = () => from.area === "texts" && !deps.textsCurrent()
          const page = held() ? undefined : await pageOf(from, job, reading)
          if (page !== undefined && !held()) areas.push(page)
        }
        signal.throwIfAborted()
        return { feed, areas, sources: read }
      }),
  }
}
