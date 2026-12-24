import type { DayEvent } from "@/lib/today-events"

// Where everything on the day's line goes. Heights follow the order of the day and not the clock:
// an empty afternoon takes no room, and ten events in one hour stay readable.

const MINUTE_MS = 60_000
/** Events this short, this close together and this many in a row fold into one group. */
const RUN_LONGEST_MS = 45 * MINUTE_MS
const RUN_GAP_MS = 10 * MINUTE_MS
const RUN_SIZE = 3

export type DayMoment = {
  id: string
  title: string
  start: number
  /** Never before `start`; equal to it for an event with no length. */
  end: number
  /** It is over. */
  past: boolean
  /** The approval a proposed event waits for; null for one that is in the calendar. */
  intentId: string | null
}

export type DayFold = {
  kind: "fold"
  id: string
  /** What is over already, folded so the card starts at now; otherwise short events back to back. */
  earlier: boolean
  events: readonly DayMoment[]
}

export type DayItem = { kind: "event"; event: DayMoment } | DayFold

/** The timed events in the order the line shows them: by start, and of two that tie the longer first. */
export function orderDay(
  events: readonly DayEvent[],
  now: number
): DayMoment[] {
  return events
    .map(({ id, title, start, end, intentId }) => {
      const from = Date.parse(start)
      const to = Math.max(from, Date.parse(end))
      return {
        id,
        title,
        start: from,
        end: to,
        past: to <= now,
        intentId: intentId ?? null,
      }
    })
    .sort((a, b) => a.start - b.start || b.end - a.end)
}

/** Neighbours in time: every event in a group overlaps another of it, or is alone. */
function clusters(events: readonly DayMoment[]): DayMoment[][] {
  const groups: DayMoment[][] = []
  let end = -Infinity
  for (const event of events) {
    const last = groups.at(-1)
    if (last !== undefined && event.start < end) last.push(event)
    else groups.push([event])
    end = Math.max(end, event.end)
  }
  return groups
}

const single = (event: DayMoment): DayItem => ({ kind: "event", event })

/**
 * Folds each run of short events back to back, except the one the owner is in the middle of. A
 * proposed event is never folded away: it waits for an answer.
 */
export function foldRuns(events: readonly DayMoment[], now: number): DayItem[] {
  const items: DayItem[] = []
  let run: DayMoment[] = []
  const flush = () => {
    const [first] = run
    const last = run.at(-1)
    if (
      first !== undefined &&
      last !== undefined &&
      run.length >= RUN_SIZE &&
      !(first.start <= now && now < last.end)
    )
      items.push({
        kind: "fold",
        id: `run ${first.id}`,
        earlier: false,
        events: run,
      })
    else items.push(...run.map(single))
    run = []
  }
  for (const group of clusters(events)) {
    const [event] = group
    if (
      event === undefined ||
      group.length > 1 ||
      event.intentId !== null ||
      event.end - event.start > RUN_LONGEST_MS
    ) {
      flush()
      items.push(...group.map(single))
      continue
    }
    const last = run.at(-1)
    if (last !== undefined && event.start - last.end > RUN_GAP_MS) flush()
    run.push(event)
  }
  flush()
  return items
}

const startOf = (item: DayItem) =>
  item.kind === "event" ? item.event.start : (item.events[0]?.start ?? 0)

/**
 * What a card shows of the day: one line for what is over, folded when it is more than one event,
 * and the next `limit` lines. What is over never takes one of those. `more` counts the events left
 * out.
 */
export function cardDay(
  events: readonly DayMoment[],
  now: number,
  limit: number
): { items: DayItem[]; more: number } {
  const isEarlier = (event: DayMoment) => event.past && event.intentId === null
  const earlier = events.filter(isEarlier)
  const items = foldRuns(
    events.filter((event) => !isEarlier(event)),
    now
  )
  const more = items
    .slice(limit)
    .reduce((n, item) => n + (item.kind === "fold" ? item.events.length : 1), 0)
  const shown = items.slice(0, limit)
  return {
    items:
      earlier.length > 1
        ? [
            { kind: "fold", id: "earlier", earlier: true, events: earlier },
            ...shown,
          ]
        : [...earlier.map(single), ...shown].sort(
            (a, b) => startOf(a) - startOf(b)
          ),
    more,
  }
}

const ROW = 44
const NOW_ROW = 36
const FOLD_ROW = 58
const OPEN_FOLD_ROW = 44
const GAP = 14
/** Room for the side tracks to come back to the line. */
const TRACK_GAP = 20
const TRUNK_X = 10
const BAR = 10
const SHORTEST_BAR = 22
const TRACK = 15
/** Side tracks never take more than this from the titles; more of them stand closer together. */
const TRACKS_WIDTH = 45
const MOST_BEADS = 6

export type DayBar = {
  key: string
  x: number
  y: number
  width: number
  height: number
  /** Dashed when it is only proposed, quiet when it is over. */
  look: "so" | "waits" | "past"
}

const lookOf = ({ intentId, past }: DayMoment): DayBar["look"] =>
  intentId !== null ? "waits" : past ? "past" : "so"

export type DayRow =
  | { kind: "now"; y: number; height: number }
  | { kind: "event"; y: number; height: number; event: DayMoment }
  | { kind: "fold"; y: number; height: number; fold: DayFold; open: boolean }

export type DayDrawing = {
  height: number
  /** Where the titles start. */
  left: number
  rows: DayRow[]
  bars: DayBar[]
  /** The curves of the side tracks, and the brackets beside folded groups. */
  tracks: { path: string; waits: boolean }[]
  brackets: string[]
  /** The centre of the now mark; null when now is not on this day. */
  now: { x: number; y: number } | null
}

type Segment =
  | { kind: "now" }
  | { kind: "fold"; fold: DayFold; open: boolean; start: number }
  | { kind: "events"; events: DayMoment[]; start: number; end: number }

/** The day as pieces that stand one under the other, in order. */
function segmentsOf(
  items: readonly DayItem[],
  open: ReadonlySet<string>
): Segment[] {
  const segments: Segment[] = []
  let waiting: DayMoment[] = []
  const flush = () => {
    for (const events of clusters(waiting))
      segments.push({
        kind: "events",
        events,
        start: Math.min(...events.map((event) => event.start)),
        end: Math.max(...events.map((event) => event.end)),
      })
    waiting = []
  }
  for (const item of items) {
    if (item.kind === "event") {
      waiting.push(item.event)
      continue
    }
    flush()
    const isOpen = open.has(item.id)
    segments.push({
      kind: "fold",
      fold: item,
      open: isOpen,
      start: Math.min(...item.events.map((event) => event.start)),
    })
    if (isOpen) waiting = [...item.events]
    flush()
  }
  flush()
  return segments
}

/** Which track each event is on: the first one that is free when it starts. */
function tracksOf(events: readonly DayMoment[]): number[] {
  const free: number[] = []
  return events.map((event) => {
    const found = free.findIndex((end) => end <= event.start)
    const track = found === -1 ? free.length : found
    free[track] = event.end
    return track
  })
}

/** The y of a moment between rows: straight lines between the moments whose y is known. */
function heightAt(
  points: readonly { at: number; y: number }[],
  at: number
): number {
  let before = points[0]
  for (const point of points.slice(1)) {
    if (before !== undefined && at < point.at)
      return (
        before.y +
        ((point.y - before.y) * (at - before.at)) / (point.at - before.at)
      )
    before = point
  }
  return before?.y ?? 0
}

function beadsOf(fold: DayFold, top: number, width: number): DayBar[] {
  const beads = fold.events.slice(0, MOST_BEADS)
  // With no length at all, or some left out, their share says nothing: all the same size.
  const share = (event: DayMoment) =>
    fold.events.length > MOST_BEADS || fold.earlier
      ? 1
      : Math.max(event.end - event.start, 5 * MINUTE_MS)
  const total = beads.reduce((sum, event) => sum + share(event), 0)
  const room = FOLD_ROW - 6 - 2.5 * (beads.length - 1)
  let y = top + 3
  return beads.map((event) => {
    const height = (room * share(event)) / total
    const bar = {
      key: `bead ${event.id} ${String(event.start)}`,
      x: TRUNK_X - width / 2,
      y,
      width,
      height,
      look: lookOf(event),
    }
    y += height + 2.5
    return bar
  })
}

/** The day as rows, bars and curves. `open` holds the ids of the folds that are open. */
export function drawDay(
  items: readonly DayItem[],
  now: number | null,
  open: ReadonlySet<string> = new Set()
): DayDrawing {
  const segments = segmentsOf(items, open)
  // Now goes inside a group it falls into, and on a row of its own otherwise.
  const inside = (segment: Segment) =>
    now !== null &&
    segment.kind === "events" &&
    segment.start <= now &&
    now < segment.end
  if (now !== null && !segments.some(inside)) {
    const next = segments.findIndex(
      (segment) =>
        segment.kind !== "now" &&
        segment.start > now &&
        !(segment.kind === "fold" && segment.fold.earlier)
    )
    segments.splice(next === -1 ? segments.length : next, 0, { kind: "now" })
  }

  const trackCounts = segments.map((segment) =>
    segment.kind === "events" ? Math.max(...tracksOf(segment.events)) + 1 : 1
  )
  const tracks = Math.max(1, ...trackCounts)
  const step = Math.min(TRACK, TRACKS_WIDTH / Math.max(1, tracks - 1))
  const width = Math.min(BAR, (step * 2) / 3)
  const x = (track: number) => TRUNK_X + track * step

  const drawing: DayDrawing = {
    height: 0,
    left: x(tracks - 1) + 24,
    rows: [],
    bars: [],
    tracks: [],
    brackets: [],
    now: null,
  }
  let y = 0
  const addNow = () => {
    drawing.rows.push({ kind: "now", y, height: NOW_ROW })
    drawing.now = { x: TRUNK_X, y: y + NOW_ROW / 2 }
    y += NOW_ROW
  }

  segments.forEach((segment, index) => {
    if (segment.kind === "now") {
      addNow()
      y += GAP / 2
      return
    }
    if (segment.kind === "fold") {
      const height = segment.open ? OPEN_FOLD_ROW : FOLD_ROW
      drawing.rows.push({
        kind: "fold",
        y,
        height,
        fold: segment.fold,
        open: segment.open,
      })
      if (!segment.open) {
        drawing.bars.push(...beadsOf(segment.fold, y, BAR))
        drawing.brackets.push(
          `M${String(TRUNK_X + 11)} ${String(y + 2)}h5v${String(FOLD_ROW - 4)}h-5`
        )
      }
      y += height + (segment.open ? GAP / 2 : GAP)
      return
    }

    const { events, end } = segment
    const placed = tracksOf(events)
    const points: { at: number; y: number }[] = []
    const point = (at: number, at_y: number) => {
      if (points.at(-1)?.at === at) points.pop()
      points.push({ at, y: at_y })
    }
    const tops: number[] = []
    let nowDone = !inside(segment)
    const placeNow = () => {
      if (nowDone || now === null) return
      nowDone = true
      addNow()
      point(now, y - NOW_ROW / 2)
    }
    for (const event of events) {
      if (now !== null && event.start > now) placeNow()
      drawing.rows.push({ kind: "event", y, height: ROW, event })
      tops.push(y)
      point(event.start, y)
      y += ROW
    }
    placeNow()
    const bottom = y - 4
    if (end > (points.at(-1)?.at ?? end)) point(end, bottom)

    const bars = events.map((event, i): DayBar => {
      const top = (tops[i] ?? 0) + 2
      return {
        key: `${event.id} ${String(event.start)}`,
        x: x(placed[i] ?? 0) - width / 2,
        y: top,
        width,
        height:
          event.end === event.start
            ? width
            : Math.max(SHORTEST_BAR, heightAt(points, event.end) - 2 - top),
        look: lookOf(event),
      }
    })
    drawing.bars.push(...bars)
    const count = trackCounts[index] ?? 1
    for (let track = 1; track < count; track++) {
      const own = bars.filter((_, i) => placed[i] === track)
      const from = Math.min(...own.map((bar) => bar.y))
      const to = Math.max(...own.map((bar) => bar.y + bar.height))
      const [a, b] = [String(x(0)), String(x(track))]
      const at = (offset: number, base: number) => String(base + offset)
      drawing.tracks.push({
        waits: own.every(({ look }) => look === "waits"),
        path:
          `M${a} ${at(-18, from)}C${a} ${at(-6, from)} ${b} ${at(-10, from)} ${b} ${at(2, from)}` +
          `L${b} ${at(-2, to)}C${b} ${at(10, to)} ${a} ${at(6, to)} ${a} ${at(18, to)}`,
      })
    }
    y += count > 1 ? TRACK_GAP : GAP
  })
  drawing.height = y
  return drawing
}
