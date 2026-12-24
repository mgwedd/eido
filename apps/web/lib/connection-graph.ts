/** A row's height and the gap under it, in the units the lines are drawn in. */
export const ROW = 52
export const GAP = 8
/** The width a line is drawn across, from a connection to eido; the picture stretches it. */
export const SPAN = 100

/** Which side of eido a connection sits on. */
export type Side = "left" | "right"

/** Where the connection at `index` goes when they sit on both sides of eido: left, right, left… */
export function place(index: number): { side: Side; row: number } {
  return {
    side: index % 2 === 0 ? "left" : "right",
    row: Math.floor(index / 2),
  }
}

/** The rows needed for `count` connections on both sides of eido. */
export const rowsFor = (count: number): number => Math.ceil(count / 2)

export const graphHeight = (rows: number): number =>
  Math.max(rows, 1) * (ROW + GAP) - GAP

const rowCentre = (row: number): number => row * (ROW + GAP) + ROW / 2

type Point = readonly [x: number, y: number]
type Curve = readonly [Point, Point, Point, Point]

const between = (a: Point, b: Point, t: number): Point => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
]

/** The part of a curve before `t` and the part after it (De Casteljau). */
function cut([a, b, c, d]: Curve, t: number): [Curve, Curve] {
  const ab = between(a, b, t)
  const bc = between(b, c, t)
  const cd = between(c, d, t)
  const abc = between(ab, bc, t)
  const bcd = between(bc, cd, t)
  const middle = between(abc, bcd, t)
  return [
    [a, ab, abc, middle],
    [middle, bcd, cd, d],
  ]
}

const round = (value: number): number => Math.round(value * 100) / 100

const path = ([a, b, c, d]: Curve): string =>
  `M${[a].flat().map(round).join(" ")}C${[b, c, d].flat().map(round).join(" ")}`

/** Where a stopped line breaks off, and where it goes on. */
const GAP_FROM = 0.34
const GAP_TO = 0.66

/**
 * The line from a connection's edge to eido's, for a picture `SPAN` wide and `graphHeight(rows)`
 * high. A stopped line comes in two pieces with a gap between them.
 */
export function wire({
  side,
  row,
  rows,
  stopped,
}: {
  side: Side
  row: number
  rows: number
  stopped: boolean
}): string[] {
  const outer = side === "left" ? 0 : SPAN
  const inner = SPAN - outer
  const curve: Curve = [
    [outer, rowCentre(row)],
    [SPAN / 2, rowCentre(row)],
    [SPAN / 2, graphHeight(rows) / 2],
    [inner, graphHeight(rows) / 2],
  ]
  if (!stopped) return [path(curve)]
  const [start] = cut(curve, GAP_FROM)
  const [, end] = cut(curve, GAP_TO)
  return [path(start), path(end)]
}
