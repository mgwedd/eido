import type { AccessZone } from "@eido/schemas"

// The geometry of the access graph: things on the left, parties on the right, a line for what
// each result is. Pure numbers, so it can be tested without a screen.

export type Box = { x: number; y: number; w: number; h: number }
export type Heading = { text: string; x: number; y: number }

export type GraphLayout = {
  /** Too narrow for icons and for parties stepped by how far outside they are. */
  small: boolean
  /** Too narrow for two sides: the parties stand in a row over one column of things. */
  stacked: boolean
  height: number
  boxes: ReadonlyMap<string, Box>
  headings: readonly Heading[]
  /** The edge of the Mac, as an SVG path; undefined when every party is on one side of it. */
  fence?: string
}

/**
 * Below this width the graph uses its small layout, below the next it is stacked, and below the
 * last a plain list stands in for it. All are for text of the usual size: larger text needs more
 * room, so they grow with it.
 */
const SMALL_WIDTH = 560
export const STACKED_WIDTH = 350
export const LIST_WIDTH = 264

/** How wide and high the target of a line's end is. It lies beside its node and never on it. */
export const PORT = 44

const ZONES: readonly { zone: AccessZone; name: string; step: number }[] = [
  { zone: "mac", name: "On your Mac", step: 2 },
  { zone: "near", name: "Just outside", step: 1 },
  { zone: "outside", name: "Outside", step: 0 },
]

/** The stacked layout: its margin, and the room its lines have beside the column. */
const SIDE = 10
const LANES = 34
const BEND = 6
/** What an arrow and its ring take, before a thing and under a party. */
const ARROW = 20
const GUTTER = SIDE + LANES + BEND + ARROW
const PARTY_TOP = 4
const PARTY_MIN = 80
const PARTY_GAP = 8

/** Whether a row holds every party; if not, the list says it better. */
export const fitsStacked = (
  width: number,
  scale: number,
  parties: number
): boolean =>
  width >= LIST_WIDTH * scale &&
  width - 2 * SIDE >= parties * (PARTY_MIN * scale + PARTY_GAP) - PARTY_GAP

/** One column under the parties, with a gap before the senders and topics. */
function stackedLayout(
  width: number,
  scale: number,
  areas: readonly string[],
  groups: readonly string[],
  parties: readonly { id: string }[]
): GraphLayout {
  const high = 44 * scale
  const step = 46 * scale
  const boxes = new Map<string, Box>()
  const each =
    (width - 2 * SIDE - PARTY_GAP * (parties.length - 1)) / parties.length
  parties.forEach(({ id }, i) =>
    boxes.set(id, {
      x: SIDE + i * (each + PARTY_GAP),
      y: PARTY_TOP,
      w: each,
      h: high,
    })
  )
  const top = PARTY_TOP + high + ARROW + LANES + BEND
  const place = (ids: readonly string[], from: number) =>
    ids.forEach((id, i) =>
      boxes.set(id, {
        x: GUTTER,
        y: from + i * step,
        w: width - GUTTER - SIDE,
        h: high,
      })
    )
  const groupsTop = top + areas.length * step + 8
  place(areas, top)
  place(groups, groupsTop)
  const end =
    groups.length === 0 ? groupsTop - 8 : groupsTop + groups.length * step
  return { small: true, stacked: true, height: end + 8, boxes, headings: [] }
}

/** Places every node. `groups` are the rows under the areas, whatever they stand for. */
export function graphLayout(input: {
  width: number
  /** How large the text is, 1 being the usual size: the boxes grow with what they hold. */
  scale?: number
  areas: readonly string[]
  groups: readonly string[]
  parties: readonly { id: string; zone: AccessZone }[]
  /** In a card, where the whole graph has to fit beside the rule it shows. */
  compact?: boolean
}): GraphLayout {
  const { width, scale = 1, areas, groups, parties, compact = false } = input
  if (width < STACKED_WIDTH * scale)
    return stackedLayout(width, scale, areas, groups, parties)
  const row = (h: number, step: number) => ({
    h: h * scale,
    step: step * scale,
  })
  const TOP = 30 * scale
  // In a card every row is as low as a finger allows.
  const AREA_ROW = compact ? row(44, 48) : row(48, 54)
  const GROUP_ROW = row(44, 48)
  const PARTY_ROW = row(50, 66)
  const small = width < SMALL_WIDTH * scale
  const edge = small ? 10 : 20
  // Between the two sides there is room for a line's end on each, however narrow it is.
  const sides = width - 2 * edge - 2 * PORT
  const left = small
    ? Math.floor(Math.min(width * 0.39, sides * 0.525))
    : Math.min(218 * scale, width * 0.28)
  const right = small
    ? Math.floor(Math.min(width * 0.34, sides * 0.475))
    : Math.min(230 * scale, width * 0.27)
  const boxes = new Map<string, Box>()
  areas.forEach((id, i) =>
    boxes.set(id, {
      x: edge,
      y: TOP + i * AREA_ROW.step,
      w: left,
      h: AREA_ROW.h,
    })
  )
  const groupsTop = TOP + areas.length * AREA_ROW.step + 26 * scale
  groups.forEach((id, i) =>
    boxes.set(id, {
      x: edge,
      y: groupsTop + i * GROUP_ROW.step,
      w: left,
      h: GROUP_ROW.h,
    })
  )
  const leftEnd = groupsTop + groups.length * GROUP_ROW.step

  const headings: Heading[] = [
    { text: "Areas", x: edge, y: 5 },
    { text: "Senders and topics", x: edge, y: groupsTop - 22 * scale },
  ]
  const partyX = (step: number) =>
    width - right - edge - (small ? 0 : step * 28)
  let y = TOP
  let fenceY: number | undefined
  let fenceX = width
  for (const { zone, name, step } of ZONES) {
    const inside = parties.filter((party) => party.zone === zone)
    if (inside.length === 0) continue
    if (zone !== "mac" && y > TOP && fenceY === undefined)
      fenceY = y - 36 * scale
    // Who is farthest outside sits level with the middle of what it could reach.
    if (zone === "outside")
      y = Math.max(y, leftEnd / 2 - (inside.length * PARTY_ROW.step) / 2)
    headings.push({ text: name, x: partyX(step), y: y - 25 * scale })
    if (zone !== "mac") fenceX = Math.min(fenceX, partyX(step) - 22)
    for (const party of inside) {
      boxes.set(party.id, { x: partyX(step), y, w: right, h: PARTY_ROW.h })
      y += PARTY_ROW.step
    }
    y += 50 * scale
  }
  const height = Math.max(leftEnd, y - 50 * scale) + 14
  return {
    small,
    stacked: false,
    height,
    boxes,
    headings,
    ...(fenceY === undefined
      ? {}
      : {
          fence: `M${String(width)} ${String(fenceY)}H${String(fenceX + 22)}Q${String(fenceX)} ${String(fenceY)} ${String(fenceX)} ${String(fenceY + 22)}V${String(height)}`,
        }),
  }
}

export type Point = readonly [number, number]

/** A line's two ends: the thing's right side, and the party's left side, spread so lines stay apart. */
export function lineEnds(
  from: Box,
  to: Box,
  index: number,
  count: number,
  spread: "from" | "to"
): readonly [Point, Point] {
  const off =
    (index - (count - 1) / 2) *
    (spread === "from" ? Math.min(8, 32 / count) : Math.min(4, 38 / count))
  return [
    [from.x + from.w, from.y + from.h / 2 + (spread === "from" ? off : 0)],
    [to.x, to.y + to.h / 2 + (spread === "to" ? off : 0)],
  ]
}

const bend = (a: Point, b: Point) => Math.max(30, (b[0] - a[0]) * 0.45)

export function linePath(a: Point, b: Point): string {
  const c = bend(a, b)
  return `M${String(a[0])} ${String(a[1])}C${String(a[0] + c)} ${String(a[1])} ${String(b[0] - c)} ${String(b[1])} ${String(b[0])} ${String(b[1])}`
}

/** The point a share of the way along the curve `linePath` draws. */
export function alongLine(a: Point, b: Point, share: number): Point {
  const c = bend(a, b)
  const rest = 1 - share
  const mix = (p0: number, p1: number, p2: number, p3: number) =>
    rest ** 3 * p0 +
    3 * rest ** 2 * share * p1 +
    3 * rest * share ** 2 * p2 +
    share ** 3 * p3
  return [mix(a[0], a[0] + c, b[0] - c, b[0]), mix(a[1], a[1], b[1], b[1])]
}

/** How thick a line is drawn: nothing at 0, and thicker the more gets through. */
export const lineWidth = (see: number): number =>
  see === 0 ? 0 : 2 + (see / 100) * 8

/** The gaps that show something is hidden: more of them, and wider, the more is. */
export const lineGaps = (hidden: number): string | undefined =>
  hidden === 0 ? undefined : `${String(44 - hidden * 3)} ${String(4 + hidden)}`

/** The end that no other line shares: before the thing, or under the party. */
export type StackedEnd = { at: Point; down: boolean }
export type StackedLine = {
  end: StackedEnd
  /**
   * Nothing where nothing gets through. `trunk` is the stretch it shares with the others, which is
   * drawn whole so that the bundle stays calm; `path` is the line's own.
   */
  pipe?: { trunk?: string; path: string; width: number }
}

const rounded = (value: number) => String(Math.round(value * 10) / 10)
const quarter = (r: number, turns: "0" | "1", x: number, y: number) =>
  `a${rounded(r)} ${rounded(r)} 0 0 ${turns} ${rounded(x)} ${rounded(y)}`

/**
 * The lines of the stacked layout. They leave the parties side by side, run down beside the
 * column like pipes, and each turns off at its thing, so none crosses another. `apart` is the end
 * where each has a node of its own.
 */
export function stackedLines(
  lines: readonly { thing: Box; party: Box; see: number; open: boolean }[],
  apart: "thing" | "party"
): StackedLine[] {
  const open = lines
    .filter((line) => line.open)
    .map((line) => ({ line, wide: Math.max(1.5, lineWidth(line.see) * 0.6) }))
    // The leftmost lane is for the leftmost party and the lowest thing.
    .sort(
      ({ line: a }, { line: b }) =>
        a.party.x - b.party.x || b.thing.y - a.thing.y
    )
  const room = open.reduce((sum, { wide }) => sum + wide + 1.5, 0)
  const fit = Math.min(1, LANES / room)
  const all = room * fit
  let used = 0
  const pipes = new Map(
    open.map(({ line, wide }, nth) => {
      const { thing, party } = line
      const width = wide * fit
      const off = used + (width + 1.5 * fit) / 2
      used += width + 1.5 * fit
      const middle = party.x + party.w / 2
      const start =
        apart === "party"
          ? middle
          : Math.max(middle - all / 2, SIDE + LANES + 2 * BEND) + off
      const lane = SIDE + LANES - all + off
      const bottom = party.y + party.h
      const level = bottom + ARROW + off
      const y =
        thing.y +
        thing.h / 2 +
        (apart === "party" ? ((open.length - 1) / 2 - nth) * 8 : 0)
      // Bends round one middle keep the lines apart, where there is room for that.
      const share = Math.min(1, (start - lane) / (2 * BEND + all))
      const first = (BEND + off) * share
      const second = (BEND + all - off) * share
      const last = BEND + all - off
      const shared = [
        `M${rounded(start)} ${rounded(bottom)}V${rounded(level - first)}`,
        quarter(first, "1", -first, first),
        `H${rounded(lane + second)}`,
        quarter(second, "0", -second, second),
        `V${rounded(y - last)}`,
      ].join("")
      const own = `${quarter(last, "0", last, last)}H${rounded(thing.x)}`
      const pipe =
        apart === "party"
          ? { path: shared + own, width }
          : {
              trunk: shared,
              path: `M${rounded(lane)} ${rounded(y - last)}${own}`,
              width,
            }
      const end: StackedEnd =
        apart === "party"
          ? { at: [start, bottom], down: true }
          : { at: [thing.x, y], down: false }
      return [line, { end, pipe }] as const
    })
  )
  return lines.map(
    (line) =>
      pipes.get(line) ?? {
        end:
          apart === "party"
            ? {
                at: [
                  line.party.x + line.party.w / 2,
                  line.party.y + line.party.h,
                ],
                down: true,
              }
            : {
                at: [line.thing.x, line.thing.y + line.thing.h / 2],
                down: false,
              },
      }
  )
}
