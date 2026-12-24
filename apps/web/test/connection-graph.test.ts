import { describe, expect, it } from "vitest"
import {
  GAP,
  graphHeight,
  place,
  ROW,
  rowsFor,
  SPAN,
  wire,
} from "../lib/connection-graph"

/** The points a path names: where it starts, its two handles, where it ends. */
const points = (d: string): [number, number][] => {
  const numbers = d.match(/-?[\d.]+/g)?.map(Number) ?? []
  return [0, 2, 4, 6].map((i): [number, number] => [
    numbers[i] ?? NaN,
    numbers[i + 1] ?? NaN,
  ])
}

const line = (side: "left" | "right", row: number, rows: number) =>
  wire({ side, row, rows, stopped: false })

describe("place", () => {
  it("fills left, then right, then the next row", () => {
    expect([0, 1, 2, 3, 4].map(place)).toEqual([
      { side: "left", row: 0 },
      { side: "right", row: 0 },
      { side: "left", row: 1 },
      { side: "right", row: 1 },
      { side: "left", row: 2 },
    ])
  })

  it.each([
    [1, 1],
    [2, 1],
    [3, 2],
    [20, 10],
  ])("%i connections take %i rows", (count, rows) => {
    expect(rowsFor(count)).toBe(rows)
  })
})

describe("graphHeight", () => {
  it("is the rows with a gap between them, and never less than one row", () => {
    expect(graphHeight(3)).toBe(172)
    expect(graphHeight(1)).toBe(52)
    expect(graphHeight(0)).toBe(52)
  })
})

describe("wire", () => {
  it("runs from the middle of its row to eido's edge, level at both ends", () => {
    expect(line("left", 0, 3).map(points)).toEqual([
      [
        [0, 26],
        [50, 26],
        [50, 86],
        [100, 86],
      ],
    ])
    expect(line("right", 2, 3).map(points)).toEqual([
      [
        [100, 146],
        [50, 146],
        [50, 86],
        [0, 86],
      ],
    ])
  })

  it("is a straight line when there is one row", () => {
    const [only] = line("left", 0, 1).map(points)
    expect(only?.map(([, y]) => y)).toEqual([26, 26, 26, 26])
  })

  it("a stopped line comes in two pieces with a clear gap between them", () => {
    const pieces = wire({ side: "left", row: 0, rows: 3, stopped: true }).map(
      points
    )
    expect(pieces).toHaveLength(2)
    const [first, second] = pieces
    expect(first?.[0]).toEqual([0, 26])
    expect(second?.[3]).toEqual([100, 86])
    const gapFrom = first?.[3]?.[0] ?? NaN
    const gapTo = second?.[0]?.[0] ?? NaN
    expect(gapTo - gapFrom).toBeGreaterThan(SPAN / 5)
  })

  it.each([1, 2, 5, 8, 13, 20])(
    "with %i connections every line starts at a place of its own, inside the picture",
    (count) => {
      const rows = rowsFor(count)
      const starts = Array.from({ length: count }, (_, index) => {
        const { side, row } = place(index)
        const [start] = points(line(side, row, rows)[0] ?? "")
        return start ?? [NaN, NaN]
      })
      expect(new Set(starts.map(String)).size).toBe(count)
      for (const [, y] of starts) {
        expect(y).toBeGreaterThanOrEqual(ROW / 2)
        expect(y).toBeLessThanOrEqual(rows * (ROW + GAP) - GAP - ROW / 2)
      }
    }
  )
})
