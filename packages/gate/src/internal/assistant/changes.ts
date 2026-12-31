import {
  datesShown,
  seeZone,
  validateGateAssistantChanges,
  widest,
} from "@eido/schemas"
import type {
  AccessArea,
  GateAssistantChanges,
  GateAssistantChangesWindow,
  GateThingsTodoItem,
} from "@eido/schemas"
import { accessHash } from "../access/layers"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { choiceInForce } from "../messages/scope"
import { THINGS_CONNECTOR } from "../things/things-routes"
import { atomically } from "../transaction"
import { apartNow, rulesHeld } from "./answers"
import { onlyKeys, optionalText } from "./args"
import type { Args } from "./args"
import {
  itemRefs,
  keepBookmark,
  keepShown,
  readBookmark,
  wasShown,
} from "./bookmarks"
import type {
  Held,
  BookmarkState,
  FeedArea,
  ItemRefs,
  Place,
  Seen,
} from "./bookmarks"
import {
  ANSWER_MOST,
  askCore,
  CALL_MS,
  decideFact,
  FACTS_TIMEOUT_MS,
  givenView,
  isPrivate,
  LOOK_AREAS,
  passwordsIn,
  TEXTS_PER_JOB,
  TEXTS_TIMEOUT_MS,
  textsOf,
  UNAVAILABLE,
} from "./look"
import type { AskCore, Decided, LookArea, Text } from "./look"
import { givenLater } from "./people"
import { datedFirst } from "./shown"
import type { AssistantContext, ToolResult } from "./types"

// `changes_since` (#1477): one call after a break that gives each item that changed since the last
// one, once and as it is now, in place of a call to every tool. Core keeps the list of what changed
// in mail, texts, money, documents and to-dos, and answers with facts, never content: the gate
// decides on each item and asks for its text exactly as `look` does. Events and reminders the gate
// reads itself and compares with what it saw. What the rules close is left out, and the answer is
// the one a Mac without it would give: the page is filled past it, and no count or place tells.

/** The tools it answers for, each only while it is on offer itself. */
export const GATHERED_TOOLS = [
  "look",
  "things_list",
  "reminders_list",
  "calendar_events",
] as const

export const CHANGES_PER_HOUR = 60
/** The most items in one answer. */
export const CHANGES_MOST = 50
/** How far back a first read of what core keeps goes. */
export const FIRST_DAYS = 30
const DAY_MS = 86_400_000
/** How far ahead events are read, as far as calendar_events can. */
export const EVENTS_AHEAD_MS = 14 * DAY_MS
/** Beyond this, events that ended since the last read are no longer told from deleted ones. */
export const EVENTS_BACK_MS = 28 * DAY_MS
const TOKEN_MAX = 200
/** How many of those that waited core is asked for at a time. */
const AGAIN_MOST = 100

export const LIVE_TIMEOUT_MS = 20_000
/** What another page of facts, and the texts after it, need at least to be worth starting. */
const PAGE_LEAST_MS = 10_000
const TEXTS_LEAST_MS = 12_000

export const CHANGES_INPUT_SCHEMA = {
  type: "object",
  properties: {
    bookmark: {
      type: "string",
      minLength: 1,
      maxLength: TOKEN_MAX,
      description:
        "The bookmark of the last answer. Leave it out only the first time",
    },
  },
  additionalProperties: false,
}

/** One item as a list tool gives it, that it is only known to be there, or nothing. */
export type View = Record<string, unknown> | "nothing" | "count"

/** One item of a list the gate reads itself. */
export type LiveItem = {
  id: string
  /** As the rules of this context are: they can change while core writes. */
  view: (context: AssistantContext) => View
  /** Whether the party gets its date. */
  dated: (context: AssistantContext) => boolean
  /** For an event: when it begins and ends, and when it was last changed (NaN when nobody says). */
  start?: number
  end?: number
  modifiedAt?: number
}
export type LiveRead = {
  items: readonly LiveItem[]
  /** Something was left out of it, so what is missing may still be there. */
  incomplete: boolean
}

export type Window = { from: number; to: number }
/** How things_list shows a to-do, and whether the party gets its date. */
export type TodoReader = {
  view: (context: AssistantContext, item: GateThingsTodoItem) => View
  dated: (context: AssistantContext, item: GateThingsTodoItem) => boolean
}

/**
 * How the list tools read and show their items, so a change reads as it does there. Each is
 * undefined when what it needs could not be read.
 */
export type LiveTools = {
  todos: (context: AssistantContext) => Promise<TodoReader | undefined>
  events: (
    context: AssistantContext,
    window: Window
  ) => Promise<LiveRead | undefined>
  /** The whole weeks calendar_events looks at for an event whose time is hidden. */
  weeks: (now: number) => Window
  reminders: (context: AssistantContext) => Promise<LiveRead | undefined>
}

type Entry = GateAssistantChanges["areas"][number]["items"][number]
type Source = GateAssistantChanges["sources"][number]

/** What core reported of one area in this call. */
type AreaRead = {
  area: FeedArea
  /** Where the bookmark is in it: 0 when the area starts afresh. */
  from: number
  /** Where the next page begins; undefined when the area starts afresh. */
  next: Omit<Place, "held"> | undefined
  held: Held | undefined
  /** How many of those that waited core looked for, in the order of their names, and what it found. */
  looked: number
  waited: Map<number, Entry>
  /** The span in which only recent items count, while the first read is not through it. */
  window: GateAssistantChangesWindow | undefined
  /** By id: an item that changed again between two pages counts where it is last. */
  entries: Map<string, Entry>
  /** Whether core said anything of it, and whether it has more, as far as anyone knows. */
  answered: boolean
  more: boolean
}

type CoreRead = {
  ask: AskCore
  feed: string | undefined
  /** The bookmark was made in another list of changes. */
  otherFeed: boolean
  areas: AreaRead[]
  sources: Map<string, Source>
}

/** What a list the gate reads itself holds now, and which items of the bookmark it lost. */
type ListRead = {
  items: readonly LiveItem[]
  gone: readonly string[]
  /** Those it can neither find nor miss, since something was left out of the read. */
  unsure: readonly string[]
  /** Up to when the read before looked ahead, for one whose date is shown or not. */
  lookedTo?: (dated: boolean) => number
}

/** What one entry gives the party, before its text is read. */
type Sight =
  | "nothing"
  | "count"
  | { given: Record<string, unknown>; dated: boolean }
  /** `hidden` once its texts showed that it is private. */
  | (Decided & { dated: boolean; hidden?: true })
type Sights = (area: FeedArea, entry: Entry) => Sight

type Due = { area: FeedArea; entry: Entry; ref: string; seen: Sight }
type Texts = {
  asked: ReadonlyMap<string, Decided>
  found: ReadonlyMap<string, Text>
}
/**
 * What of an area is given in this answer: those that waited, then what changed since with a date,
 * then what has none.
 */
type Turn = {
  waited: Due[]
  due: Due[]
  undated: Due[]
  /** Those that waited are not all read yet, so nothing else of the area is due. */
  behind: boolean
  /** The ones without a date have to wait. */
  waits: boolean
}

const placeOf = (
  after: number,
  window: GateAssistantChangesWindow | undefined,
  held?: Held
): Place => ({
  after: Math.max(0, after),
  ...(window === undefined ? {} : { window }),
  ...(held === undefined ? {} : { held }),
})

const isDated = (seen: Sight): boolean =>
  typeof seen === "object" &&
  seen.dated &&
  ("given" in seen || seen.hidden !== true)

/** The names of those whose turn it is, in an order that tells nothing of them. */
const waitedIn = ({ held }: AreaRead): string[] =>
  held?.all === true ? Object.keys(held.places).sort() : []

/** Those without a date still wait for the rest of the area. */
const holds = ({ held }: AreaRead): boolean =>
  held !== undefined && held.all !== true

/** Sorts what was read of an area. */
function turnOf(refs: ItemRefs, read: AreaRead, sight: Sights): Turn {
  const { area, held, entries } = read
  const names = waitedIn(read)
  const dueAs = (entry: Entry, ref = refs.ref(area, entry.id)): Due => ({
    area,
    entry,
    ref,
    seen: sight(area, entry),
  })
  const waited = names.flatMap((ref): Due[] => {
    const entry = read.waited.get(held?.places[ref] ?? -1)
    // One that changed again since stands with what is new.
    return entry === undefined || entries.has(entry.id)
      ? []
      : [dueAs(entry, ref)]
  })
  const all = [...entries.values()]
    .sort((a, b) => a.seq - b.seq)
    .map((entry) => dueAs(entry))
  const hasNoDate = ({ seen }: Due) => seen !== "nothing" && !isDated(seen)
  return {
    waited,
    due: all.filter((one) => !hasNoDate(one)),
    undated: all
      .filter(hasNoDate)
      .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)),
    behind: read.looked < names.length,
    waits: read.more || holds(read),
  }
}

/**
 * All that is due in this answer, in its order, and the area that has to be read on before anything
 * after it is due. What stands later would tell otherwise how much of an earlier area was left out.
 */
function dueIn(
  core: CoreRead,
  refs: ItemRefs,
  sight: Sights
): { due: Due[]; open?: AreaRead } {
  const due: Due[] = []
  for (const read of core.areas) {
    if (!read.answered) continue
    const turn = turnOf(refs, read, sight)
    due.push(...turn.waited)
    if (!turn.behind) due.push(...turn.due, ...(turn.waits ? [] : turn.undated))
    if (turn.behind || read.more) return { due, open: read }
  }
  return { due }
}

/**
 * The context with the rules as they are now, for a stretch of work that waits for nothing: to read
 * them is to verify the whole signed record, which is too much for each item.
 */
export function asNow(context: AssistantContext): AssistantContext {
  const rules = context.access()
  return { ...context, access: () => rules }
}

const opens = (context: AssistantContext, area: AccessArea): boolean =>
  widest(context.access().layers, area, context.party).see > 0

const isLookArea = (area: AccessArea): area is LookArea =>
  LOOK_AREAS.some((own) => own === area)

/** An area with a feed of its own: nothing tells of a memory that changed. */
const isFeedArea = (area: LookArea): area is Exclude<LookArea, "memories"> =>
  area !== "memories"

/** `work`, or undefined when it takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

export async function changesSince(
  args: Args,
  given: AssistantContext,
  live: LiveTools
): Promise<ToolResult> {
  onlyKeys(args, ["bookmark"])
  const token = optionalText(args, "bookmark", { min: 1, max: TOKEN_MAX })
  // An item can turn out to have no room, or to be private: nobody on it may take a number then.
  const later = givenLater(given.people)
  const context: AssistantContext = { ...given, people: later.people }
  const unchanged = rulesHeld(context)
  const { db, party } = context
  const began = context.now()
  const left = (): number => began + CALL_MS - context.now()
  const start = asNow(context)
  const reads = (tool: (typeof GATHERED_TOOLS)[number], area: AccessArea) =>
    context.gathers?.includes(tool) === true && opens(start, area)
  const refs = itemRefs(db, party)
  const stored =
    token === undefined ? undefined : readBookmark(db, party, token)

  // Which conversations are open, for texts: core may hold one the owner has closed since.
  const chosen = choiceInForce(db)
  const areas: FeedArea[] = [
    ...LOOK_AREAS.filter(isFeedArea).filter(
      (area) =>
        reads("look", area) && (area !== "texts" || chosen !== undefined)
    ),
    ...(reads("things_list", "todos") ? (["todos"] as const) : []),
  ]
  const readsEvents = reads("calendar_events", "calendar")
  const readsReminders = reads("reminders_list", "todos")
  const [core, todos, events, reminders] = await Promise.all([
    readCore(context, areas, stored, began),
    areas.includes("todos")
      ? within(LIVE_TIMEOUT_MS, live.todos(context))
      : undefined,
    readsEvents
      ? within(LIVE_TIMEOUT_MS, readEvents(context, live, refs, stored, began))
      : undefined,
    readsReminders
      ? within(LIVE_TIMEOUT_MS, readReminders(context, live, refs, stored))
      : undefined,
  ])
  if (core === undefined) return { outcome: "failed", message: UNAVAILABLE }
  // What a to-do is kept in decides on it, so without that all of them wait for the next call.
  const withoutTodos = areas.includes("todos") && todos === undefined
  if (withoutTodos)
    core.areas = core.areas.filter(({ area }) => area !== "todos")

  // Whatever the reason a bookmark cannot be used, the answer is the same one: everything afresh.
  const known = core.otherFeed ? undefined : stored
  const lists = [
    {
      list: "calendar",
      area: "calendar",
      wanted: readsEvents,
      read: events,
      before: known?.calendar,
    },
    {
      list: "reminders",
      area: "todos",
      wanted: readsReminders,
      read: reminders,
      before: known?.reminders,
    },
  ] as const

  /** The ids of those that only their texts show to be private. */
  const hidden = new Set<string>()
  const sights = (at: AssistantContext): Sights => {
    const rules = accessHash(at.access().layers)
    return (area, entry) => {
      const seen = sightOf(at, todos, refs, rules, area, entry)
      const isHidden =
        typeof seen === "object" && "fact" in seen && hidden.has(seen.fact.id)
      // How far back a read goes would tell a date: one that is hidden drops out of it on its day.
      if (entry.backlog === true && (isHidden || !isDated(seen)))
        return "nothing"
      return isHidden ? { ...seen, hidden: true } : seen
    }
  }
  let texts: Texts = { asked: new Map(), found: new Map() }
  let passwords: readonly string[] = []
  for (let known = -1; known < hidden.size;) {
    known = hidden.size
    await readFurther(context, refs, core, left, sights)
    const before = asNow(context)
    const listed = lists.reduce(
      (sum, { area, read, before: seen }) =>
        read === undefined
          ? sum
          : sum +
            // One that is only counted takes no place in the answer.
            compare(before, refs, area, read, seen).changes.filter(
              ({ view }) => view !== "count"
            ).length,
      0
    )
    const { due } = dueIn(core, refs, sights(before))
    // All of them anew, since a password that one gives away is hidden in all.
    // With one to spare: that it is private has to be known before the answer counts as full.
    const read = await readTexts(core, due, CHANGES_MOST + 1 - listed)
    if (read === undefined) return { outcome: "failed", message: UNAVAILABLE }
    texts = read
    passwords = passwordsIn(texts.asked.values(), texts.found)
    // What the model wrote can hold one of the owner's words for private subjects. Then the item is
    // one without a date, and where it stood must not tell: the answer is made again without it.
    for (const { area, seen } of due) {
      if (typeof seen !== "object" || !("fact" in seen)) continue
      const { id } = seen.fact
      const [asked, text] = [texts.asked.get(id), texts.found.get(id)]
      if (
        asked !== undefined &&
        text !== undefined &&
        isLookArea(area) &&
        isDated(seen) &&
        givenView(before, area, asked, text, passwords, { same: unchanged })?.[
          "withheld"
        ] === true
      )
        hidden.add(id)
    }
    if (left() < TEXTS_TIMEOUT_MS) break
  }

  // A name was left in one of them for people to be hidden, and is a password too. To go on under
  // other rules would pass over that item for good.
  if (
    !unchanged() &&
    [...texts.found.values()].some(({ left: isLeft }) => isLeft === true)
  )
    return { outcome: "failed", message: UNAVAILABLE }
  // Decided again: core and the lists took a while. From here on nothing waits.
  const now = asNow(context)
  const sameChoice = !areas.includes("texts") || choiceInForce(db) === chosen
  const isOpen = (area: AccessArea): boolean =>
    opens(now, area) && (area !== "texts" || sameChoice)
  const sight = sights(now)
  const items: { item: Record<string, unknown>; dated: boolean }[] = []
  const shown = new Set<string>()
  const same = new Set<string>()
  const closed = new Set<string>()
  let length = 0
  let onlyCounted = 0
  let more = false
  /** Puts an item in the answer, unless it is full. */
  const give = (
    area: AccessArea,
    ref: string,
    { area: thingsArea, ...view }: Record<string, unknown>,
    dated: boolean
  ): boolean => {
    const item = {
      area,
      ref,
      ...view,
      // Things has areas of its own, and a to-do says which it is in.
      ...(thingsArea === undefined ? {} : { thingsArea }),
    }
    const size = JSON.stringify(item).length
    if (
      items.length === CHANGES_MOST ||
      (items.length > 0 && length + size > ANSWER_MOST)
    ) {
      more = true
      return false
    }
    length += size
    items.push({ item, dated })
    if (view["gone"] !== true) shown.add(ref)
    return true
  }

  const next: BookmarkState = {
    ...known,
    ...(core.feed === undefined ? {} : { feed: core.feed }),
    places: { ...known?.places },
  }
  for (const { list, area, read, before } of lists) {
    // One the owner closed meanwhile keeps its place, like one that was closed before.
    if (read === undefined || !isOpen(area)) continue
    const found = compare(now, refs, area, read, before)
    const { digests, changes } = found
    for (const ref of found.same) same.add(ref)
    for (const ref of found.closed) closed.add(ref)
    for (const { ref, view, digest, was, dated } of changes) {
      if (view === "count") onlyCounted += 1
      else if (!give(area, ref, view, dated)) {
        // As it was, so that the next call finds the same change.
        if (was !== undefined) digests[ref] = was
        continue
      }
      if (digest !== undefined) digests[ref] = digest
    }
    for (const ref of read.unsure) {
      const was = before?.digests[ref]
      if (was !== undefined) digests[ref] = was
    }
    next[list] = {
      digests,
      at: began,
      until: began + EVENTS_AHEAD_MS,
      ...(read.unsure.length > 0 && before !== undefined
        ? {
            since: Object.fromEntries(
              read.unsure.map((ref) => [ref, lastThere(before, ref)])
            ),
          }
        : {}),
    }
  }
  /** Gives one of core's items; `undated` when it turns out to be one, and those are not due yet. */
  const giveEntry = (
    area: FeedArea,
    { entry, ref, seen }: Due,
    undatedToo: boolean
  ): "done" | "full" | "undated" => {
    if (seen === "nothing") {
      if (entry.gone !== true) closed.add(ref)
      return "done"
    }
    if (seen === "count") {
      closed.add(ref)
      onlyCounted += 1
      return "done"
    }
    let view: Record<string, unknown> | undefined
    if ("given" in seen) view = seen.given
    else {
      const asked = texts.asked.get(seen.fact.id)
      if (asked === undefined) {
        more = true
        return "full"
      }
      // Without its text it is gone since, which core's list says in a later place.
      const text = texts.found.get(seen.fact.id)
      view =
        text && isLookArea(area)
          ? givenView(now, area, asked, text, passwords, { same: unchanged })
          : undefined
      if (view === undefined) return "done"
    }
    // What the model wrote can hold one of the owner's words for private subjects.
    const dated = view["withheld"] !== true && isDated(seen)
    if (entry.backlog === true && !dated) {
      closed.add(ref)
      return "done"
    }
    if (!dated && !undatedToo) return "undated"
    return give(area, ref, view, dated) ? "done" : "full"
  }
  // Nothing of an area comes before all of those ahead of it that is due.
  let stopped = false
  for (const read of core.areas) {
    const { area, held, window } = read
    if (!read.answered || read.next === undefined || !isOpen(area)) continue
    if (stopped) {
      next.places[area] = placeOf(read.from, window, held)
      continue
    }
    const turn = turnOf(refs, read, sight)
    const names = waitedIn(read)
    const stop = turn.waited.findIndex(
      (one) => giveEntry(area, one, true) === "full"
    )
    const later = [
      ...(stop < 0 ? [] : turn.waited.slice(stop).map(({ ref }) => ref)),
      ...names.slice(read.looked),
    ]
    if (later.length > 0) {
      stopped = more = true
      next.places[area] = placeOf(read.from, window, {
        places: placesOf(later, held),
        all: true,
      })
      continue
    }

    const gaveBefore = items.length + onlyCounted
    const list = [...turn.due, ...(turn.waits ? [] : turn.undated)]
    const waiting = turn.waits ? [...turn.undated] : []
    let at = 0
    for (let one = list[at]; one !== undefined; one = list[at]) {
      const given = giveEntry(area, one, at >= turn.due.length)
      if (given === "full") break
      if (given === "undated") (turn.waits ? waiting : list).push(one)
      at += 1
    }
    const gave = items.length + onlyCounted > gaveBefore
    stopped = at < list.length || read.more
    if (at < list.length && !gave && gaveBefore > 0 && !holds(read)) {
      // Others filled this answer, so it begins in the next one.
      next.places[area] = placeOf(read.from, window)
      continue
    }
    const first = at < turn.due.length ? list[at] : undefined
    const after = first === undefined ? read.next.after : first.entry.seq - 1
    waiting.push(...list.slice(Math.max(at, turn.due.length)))
    const places = new Map(
      holds(read) ? Object.entries(held?.places ?? {}) : []
    )
    // One that changed again stands where it is now.
    for (const { id } of read.entries.values())
      places.delete(refs.ref(area, id))
    for (const { ref, entry } of waiting)
      if (entry.seq <= after) places.set(ref, entry.seq)
    const waits = { places: Object.fromEntries(places) }
    // An area that takes more than one answer ends with a turn of those that waited, also of none:
    // whether there is one would tell as much. Without `more` when time ran out in the middle: on a
    // Mac without what is closed it might not have. The next call goes on from there.
    const several = holds(read) || gave || places.size > 0
    if (first !== undefined || read.more)
      next.places[area] = placeOf(after, window, several ? waits : undefined)
    else if (holds(read) || places.size > 0) {
      more = true
      next.places[area] = placeOf(after, window, { ...waits, all: true })
    } else next.places[area] = placeOf(after, window)
  }

  const stillSyncing = behind(
    [...core.sources.values()].filter(
      (source) =>
        (source.syncing ||
          (withoutTodos && source.connector === THINGS_CONNECTOR)) &&
        areas.some((area) => source.areas.includes(area) && isOpen(area))
    ),
    lists
      .filter(
        ({ area, wanted, read }) => wanted && read === undefined && isOpen(area)
      )
      .map(({ before }) => before?.at)
  )

  const bookmark = atomically(db, () => {
    const rules = accessHash(now.access().layers)
    keepShown(db, party, { rules, shown, same, closed }, began)
    append(db, {
      actor: "gate",
      action: "assistant.looked.changes",
      target: `items:${String(items.length + onlyCounted)}`,
      detailHash: payloadHash({
        party,
        areas: items.map(({ item }) => String(item["area"])),
        onlyCounted,
      }),
    })
    return keepBookmark(db, party, next, began, token)
  })
  return {
    outcome: "ok",
    value: {
      // In the order they changed, one without a date would be dated by those around it.
      items: datedFirst(
        items,
        ({ dated }) => dated,
        ({ item }) => String(item["ref"])
      ).map(({ item }): unknown =>
        JSON.parse(later.settle(JSON.stringify(item)))
      ),
      ...(onlyCounted > 0 ? { onlyCounted } : {}),
      bookmark,
      ...(more ? { more: true } : {}),
      ...(token !== undefined && known === undefined
        ? { startedOver: true }
        : {}),
      ...(known === undefined ? { days: FIRST_DAYS } : {}),
      ...(stillSyncing.length > 0 ? { stillSyncing } : {}),
    },
  }
}

/**
 * What eido has not caught up with: the sources core is still reading, and Apple's lists when one
 * could not be read now, with when each of those was read last.
 */
function behind(
  sources: readonly Source[],
  unread: readonly (number | undefined)[]
): { connector: string; lastSyncedAt?: string }[] {
  const named = sources.map(({ connector, lastSyncedAt }) => ({
    connector,
    ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
  }))
  if (
    unread.length === 0 ||
    named.some(({ connector }) => connector === APPLE_CONNECTOR)
  )
    return named
  const times = unread.filter((time) => time !== undefined)
  return [
    ...named,
    {
      connector: APPLE_CONNECTOR,
      ...(times.length < unread.length
        ? {}
        : { lastSyncedAt: new Date(Math.min(...times)).toISOString() }),
    },
  ]
}

/** What the rules, as they are now, give of one entry in core's list of changes. */
function sightOf(
  context: AssistantContext,
  todos: TodoReader | undefined,
  refs: ItemRefs,
  rules: string,
  area: FeedArea,
  entry: Entry
): Sight {
  // There is nothing left to decide it by but that it was the party's to know. Nor is it known whether
  // its date was shown, so it has none: where it went among the others could tell it.
  if (entry.gone === true)
    return wasShown(context.db, context.party, refs.ref(area, entry.id), rules)
      ? { given: { gone: true }, dated: false }
      : "nothing"
  if (area === "todos") {
    if (entry.todo === undefined || todos === undefined) return "nothing"
    const view = todos.view(context, entry.todo)
    return typeof view === "string"
      ? view
      : {
          given: view,
          dated: view["withheld"] !== true && todos.dated(context, entry.todo),
        }
  }
  if (entry.fact === undefined) return "nothing"
  const decision = decideFact(context, area, entry.fact)
  const zone = seeZone(decision.level.see)
  return zone === "nothing" || zone === "count"
    ? zone
    : {
        fact: entry.fact,
        ...decision,
        dated: datesGiven(context, { fact: entry.fact, ...decision }),
      }
}

/** Whether the party gets the date of an item core has: one that is withheld comes without. */
const datesGiven = (context: AssistantContext, item: Decided): boolean =>
  datesShown(item.level) &&
  !(item.level.hide.includes("sensitive") && isPrivate(context, item))

/** The places of the next of those that waited, if there are any. */
function againOf(read: AreaRead): { again?: number[] } {
  const names = waitedIn(read).slice(read.looked, read.looked + AGAIN_MOST)
  return names.length === 0
    ? {}
    : { again: names.map((ref) => read.held?.places[ref] ?? 0) }
}

/** Where these stand, of those that wait. */
const placesOf = (
  names: readonly string[],
  held: Held | undefined
): Record<string, number> =>
  Object.fromEntries(names.map((ref) => [ref, held?.places[ref] ?? 0]))

/**
 * Asks core for the next page of these areas; false when it gave none that can be used. Only the
 * first page can come from another list of changes than the bookmark.
 */
async function readPage(
  context: AssistantContext,
  core: CoreRead,
  asked: readonly AreaRead[],
  timeoutMs: number,
  first = false
): Promise<boolean> {
  const since = new Date(context.now() - FIRST_DAYS * DAY_MS).toISOString()
  const apart = asked.some(({ area }) => area === "email")
    ? apartNow(context)
    : undefined
  const answer = validateGateAssistantChanges(
    await core.ask(
      {
        kind: "changes",
        ...(core.feed === undefined ? {} : { feed: core.feed }),
        areas: asked.map((read) => ({
          area: read.area,
          ...read.next,
          ...againOf(read),
        })),
        days: FIRST_DAYS,
        limit: CHANGES_MOST,
        party: context.party,
        layers: [...context.access().layers],
        ...(apart === undefined ? {} : { apart }),
      },
      timeoutMs
    )
  )
  if (!answer.ok) return false
  const { feed, sources } = answer.value
  if (core.feed !== undefined && core.feed !== feed) {
    if (!first) return false
    core.otherFeed = true
    for (const read of core.areas) {
      read.from = 0
      read.next = undefined
      read.held = undefined
      read.window = undefined
    }
  }
  core.feed = feed
  for (const source of sources)
    if (core.sources.get(source.connector)?.syncing !== true)
      core.sources.set(source.connector, source)
  for (const read of asked) {
    const found = answer.value.areas.find(({ area }) => area === read.area)
    if (found === undefined) continue
    read.answered = true
    if (found.again !== undefined) {
      for (const entry of found.items) read.waited.set(entry.seq, entry)
      read.looked += found.again
      continue
    }
    read.more = found.more
    // A page can be cut before the end of what core scanned, so the span is kept here as well.
    read.window ??=
      found.window ??
      (read.next === undefined ? { upTo: found.upTo, since } : undefined)
    for (const entry of found.items) read.entries.set(entry.id, entry)
    read.next = placeOf(found.upTo, read.window)
  }
  return true
}

/** The first page of every open area core has. */
async function readCore(
  context: AssistantContext,
  areas: readonly FeedArea[],
  stored: BookmarkState | undefined,
  began: number
): Promise<CoreRead | undefined> {
  const core: CoreRead = {
    ask: askCore(context),
    feed: stored?.feed,
    otherFeed: false,
    areas: areas.map((area) => {
      const { held, ...next } = stored?.places[area] ?? { after: undefined }
      return {
        area,
        from: next.after ?? 0,
        next: next.after === undefined ? undefined : next,
        held,
        looked: 0,
        waited: new Map(),
        window: "window" in next ? next.window : undefined,
        entries: new Map(),
        answered: false,
        more: true,
      }
    }),
    sources: new Map(),
  }
  if (areas.length === 0) return core
  const timeout = began + FACTS_TIMEOUT_MS - context.now()
  const read = await readPage(context, core, core.areas, timeout, true)
  return read ? core : undefined
}

/**
 * Reads on until the answer is full, with one to spare: a short page would tell that something on
 * it was left out. It stops early only for want of time.
 */
async function readFurther(
  context: AssistantContext,
  refs: ItemRefs,
  core: CoreRead,
  left: () => number,
  sights: (at: AssistantContext) => Sights
): Promise<void> {
  while (left() >= PAGE_LEAST_MS + TEXTS_LEAST_MS) {
    const { due, open } = dueIn(core, refs, sights(asNow(context)))
    const given = due.filter(({ seen }) => typeof seen === "object").length
    if (open === undefined || given > CHANGES_MOST) return
    const was = [open.looked, open.next?.after, open.more].join()
    const timeout = Math.min(FACTS_TIMEOUT_MS, left() - TEXTS_LEAST_MS)
    if (!(await readPage(context, core, [open], timeout))) return
    if ([open.looked, open.next?.after, open.more].join() === was) return
  }
}

/** The texts of as many items as the answer has room for; undefined when core did not give them. */
async function readTexts(
  core: CoreRead,
  due: readonly Due[],
  room: number
): Promise<
  { asked: Map<string, Decided>; found: Map<string, Text> } | undefined
> {
  const wanted = due
    .map(({ seen }) => seen)
    .filter((seen) => typeof seen === "object")
    .slice(0, Math.max(0, room))
    .filter((seen) => "fact" in seen)
  const jobs: Promise<ReadonlyMap<string, Text> | undefined>[] = []
  for (let at = 0; at < wanted.length; at += TEXTS_PER_JOB)
    jobs.push(textsOf(core.ask, wanted.slice(at, at + TEXTS_PER_JOB), wanted))
  const found = new Map<string, Text>()
  for (const texts of await Promise.all(jobs)) {
    // To go on without them would pass over these items for good.
    if (texts === undefined) return undefined
    for (const [id, text] of texts) found.set(id, text)
  }
  return { asked: new Map(wanted.map((one) => [one.fact.id, one])), found }
}

/** The refs of a bookmark that a read did not find and the party knows of. */
const missing = (
  context: AssistantContext,
  before: Seen | undefined,
  found: ReadonlySet<string>
): string[] =>
  knownTo(
    context,
    Object.keys(before?.digests ?? {}).filter((ref) => !found.has(ref))
  )

/** Those of them that the party was given under the rules as they are. */
function knownTo(
  { db, party, access }: AssistantContext,
  refs: readonly string[]
): string[] {
  const rules = accessHash(access().layers)
  return refs.filter((ref) => wasShown(db, party, ref, rules))
}

/** When an item of a list was there last. */
const lastThere = (before: Seen, ref: string): number =>
  before.since?.[ref] ?? before.at

async function readEvents(
  context: AssistantContext,
  live: LiveTools,
  refs: ItemRefs,
  stored: BookmarkState | undefined,
  now: number
): Promise<ListRead | undefined> {
  // A window that moves with the clock would tell when one whose time is hidden ends or comes in.
  const weeks = live.weeks(now)
  const read = await live.events(context, weeks)
  if (read === undefined) return undefined
  const before = stored?.calendar
  const rules = asNow(context)
  const items = read.items.filter(
    (item) =>
      !item.dated(rules) ||
      ((item.start ?? NaN) < now + EVENTS_AHEAD_MS &&
        (item.end ?? NaN) >= now) ||
      // One the party has a time of that was moved out of these days.
      (before?.digests[refs.ref("calendar", item.id)] !== undefined &&
        ((item.start ?? NaN) >= now || (item.modifiedAt ?? NaN) > before.at))
  )
  if (before === undefined) return { items, gone: [], unsure: [] }
  const lookedTo = (dated: boolean) =>
    dated ? before.until : live.weeks(before.at).to
  const found = new Set(read.items.map(({ id }) => refs.ref("calendar", id)))
  const lost = missing(context, before, found).filter(
    (ref) => now - lastThere(before, ref) <= EVENTS_BACK_MS
  )
  if (lost.length === 0) return { items, gone: [], unsure: [], lookedTo }
  // One that ended since then is not gone: it is still in the calendar.
  let { incomplete } = read
  let { from } = live.weeks(
    Math.min(...lost.map((ref) => lastThere(before, ref)))
  )
  for (; from < weeks.from; from += EVENTS_AHEAD_MS) {
    const to = Math.min(weeks.from, from + EVENTS_AHEAD_MS)
    const past = await live.events(context, { from, to })
    if (past === undefined) return undefined
    incomplete ||= past.incomplete
    for (const { id } of past.items) found.add(refs.ref("calendar", id))
  }
  const left = lost.filter((ref) => !found.has(ref))
  return incomplete
    ? { items, gone: [], unsure: left, lookedTo }
    : { items, gone: left, unsure: [], lookedTo }
}

async function readReminders(
  context: AssistantContext,
  live: LiveTools,
  refs: ItemRefs,
  stored: BookmarkState | undefined
): Promise<ListRead | undefined> {
  const read = await live.reminders(context)
  if (read === undefined) return undefined
  const { items, incomplete } = read
  const found = new Set(items.map(({ id }) => refs.ref("todos", id)))
  const lost = missing(context, stored?.reminders, found)
  return incomplete
    ? { items, gone: [], unsure: lost }
    : { items, gone: lost, unsure: [] }
}

type Change = {
  ref: string
  view: Record<string, unknown> | "count"
  dated: boolean
  /** Its digest now, and in the bookmark; without one now it is gone. */
  digest?: string
  was?: string
}

/**
 * What of a list reads differently than at the bookmark. The digest is of what the party gets of
 * an item, so a change in a part that is hidden from it is none.
 */
function compare(
  context: AssistantContext,
  refs: ItemRefs,
  area: AccessArea,
  { items, gone, lookedTo }: ListRead,
  before: Seen | undefined
): {
  digests: Record<string, string>
  changes: Change[]
  /** The refs of those the party has as they are, and of those it gets nothing of. */
  same: string[]
  closed: string[]
} {
  const digests: Record<string, string> = {}
  const changes: Change[] = []
  const same: string[] = []
  const closed: string[] = []
  const met = new Set<string>()
  const rules = accessHash(context.access().layers)
  for (const item of items) {
    const ref = refs.ref(area, item.id)
    if (met.has(ref)) continue
    met.add(ref)
    const view = item.view(context)
    // Forgotten with it: nobody is told that one is gone which they no longer get.
    if (view === "nothing") {
      closed.push(ref)
      continue
    }
    // Known only by number now, so nobody is told that this one is gone.
    if (view === "count") closed.push(ref)
    const digest = refs.digest(ref, view)
    const was = before?.digests[ref]
    // The days moved on and it came into view. Nobody changed it. One the party had is told again: it
    // was moved further off before, and the party was told that it is gone.
    const onlyNearer =
      was === undefined &&
      before !== undefined &&
      item.start !== undefined &&
      item.start >= (lookedTo?.(item.dated(context)) ?? 0) &&
      !((item.modifiedAt ?? NaN) > before.at) &&
      !wasShown(context.db, context.party, ref, rules)
    // One that is only counted is counted once.
    if (
      was === digest ||
      onlyNearer ||
      (view === "count" && was !== undefined)
    ) {
      digests[ref] = digest
      if (was === digest && view !== "count") same.push(ref)
    } else
      changes.push({
        ref,
        view,
        dated:
          view === "count" ||
          (view["withheld"] !== true && item.dated(context)),
        digest,
        ...(was === undefined ? {} : { was }),
      })
  }
  for (const ref of knownTo(context, gone)) {
    const was = before?.digests[ref]
    if (was !== undefined)
      changes.push({
        ref,
        view: { gone: true },
        // Among those with a date it would tell when it was.
        dated: false,
        was,
      })
  }
  return {
    digests,
    changes: datedFirst(
      changes,
      ({ dated }) => dated,
      ({ ref }) => ref
    ),
    same,
    closed,
  }
}
