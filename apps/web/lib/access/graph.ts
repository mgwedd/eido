import type { AccessZone } from "@eido/schemas"

// The geometry of the access graph: things on the left, parties on the right, a line for what
// each result is. Pure numbers, so it can be tested without a screen.

export type Box = { x: number; y: number; w: number; h: number }
export type Heading = { text: string; x: number; y: number }

export type GraphLayout = {
  /** Too narrow for icons and for parties stepped by how far outside they are. */
  small: boolean
  height: number
  boxes: ReadonlyMap<string, Box>
  headings: readonly Heading[]
  /** The edge of the Mac, as an SVG path; undefined when every party is on one side of it. */
  fence?: string
}

/**
 * Below this width the graph uses its small layout, and below the next a plain list stands in for
 * it. Both are for text of the usual size: larger text needs more room, so they grow with it.
 */
export const SMALL_WIDTH = 560
export const LIST_WIDTH = 400

/** How wide and high the target of a line's end is. It lies beside its node and never on it. */
export const PORT = 44

const ZONES: readonly { zone: AccessZone; name: string; step: number }[] = [
  { zone: "mac", name: "On your Mac", step: 2 },
  { zone: "near", name: "Just outside", step: 1 },
  { zone: "outside", name: "Outside", step: 0 },
]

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
  // Between the two sides there is room for a line's end on each.
  const left = small
    ? Math.round(width * 0.39)
    : Math.min(218 * scale, width * 0.28)
  const right = small
    ? Math.round(width * 0.34)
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
