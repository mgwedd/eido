import { describe, expect, test } from "vitest"
import {
  alongLine,
  graphLayout,
  lineEnds,
  lineGaps,
  linePath,
  lineWidth,
  LIST_WIDTH,
  PORT,
  type Box,
} from "../lib/access/graph"

const areas = ["a1", "a2", "a3", "a4", "a5", "a6"]
const groups = ["g1", "g2", "g3", "g4", "g5", "more"]
const parties = [
  { id: "eido", zone: "mac" },
  { id: "claude", zone: "outside" },
] as const

const overlap = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

// Under LIST_WIDTH there is no graph; with text twice as large, that is twice as wide.
describe.each([
  [LIST_WIDTH, 1],
  [559, 1],
  [640, 1],
  [760, 1],
  [1200, 1],
  [LIST_WIDTH * 2, 2],
  [1200, 2],
])("at %i px wide, with text %i times as large", (width, scale) => {
  const layout = graphLayout({ width, scale, areas, groups, parties })
  const boxes = [...layout.boxes.values()]

  test("no node covers another or leaves the stage", () => {
    boxes.forEach((box, i) => {
      expect(boxes.slice(i + 1).some((other) => overlap(box, other))).toBe(
        false
      )
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.w).toBeLessThanOrEqual(width)
      expect(box.y + box.h).toBeLessThanOrEqual(layout.height)
      // A finger's width, and as much more as the text in it is larger.
      expect(box.h).toBeGreaterThanOrEqual(44 * scale)
    })
  })

  test("there is room between the two sides for a line and its arrow", () => {
    const left = Math.max(
      ...[...areas, ...groups].map((id) => {
        const box = layout.boxes.get(id)
        return (box?.x ?? 0) + (box?.w ?? 0)
      })
    )
    const right = Math.min(
      ...parties.map((party) => layout.boxes.get(party.id)?.x ?? 0)
    )
    expect(right - left).toBeGreaterThanOrEqual(30)
    // The target of each line's end is beside its node, and neither reaches the other's.
    expect(right - left).toBeGreaterThanOrEqual(2 * PORT)
  })
})

test("the fence runs between what is on the Mac and what is outside", () => {
  const layout = graphLayout({ width: 760, areas, groups, parties })
  const y = Number(/^M760 ([\d.]+)H/.exec(layout.fence ?? "")?.[1])
  const eido = layout.boxes.get("eido")
  expect(y).toBeGreaterThan((eido?.y ?? 0) + (eido?.h ?? 0))
  expect(y).toBeLessThan(layout.boxes.get("claude")?.y ?? 0)
  expect(layout.headings.map((heading) => heading.text)).toEqual([
    "Areas",
    "Senders and topics",
    "On your Mac",
    "Outside",
  ])
})

test("with nobody on the Mac there is no fence", () => {
  expect(
    graphLayout({ width: 760, areas, groups, parties: [parties[1]] }).fence
  ).toBeUndefined()
})

test("a line is thicker the more gets through, and gapped the more is hidden", () => {
  expect([0, 5, 45, 100].map(lineWidth)).toEqual([0, 2.4, 5.6, 10])
  expect(lineGaps(0)).toBeUndefined()
  expect(lineGaps(2)).toBe("38 6")
  expect(lineGaps(6)).toBe("26 10")
})

test("lines leave one node apart and meet the others in the middle", () => {
  const from = { x: 0, y: 0, w: 100, h: 50 }
  const to = { x: 300, y: 100, w: 100, h: 50 }
  expect(lineEnds(from, to, 0, 2, "from")).toEqual([
    [100, 21],
    [300, 125],
  ])
  expect(lineEnds(from, to, 1, 2, "to")).toEqual([
    [100, 25],
    [300, 127],
  ])
  expect(linePath([0, 0], [100, 40])).toBe("M0 0C45 0 55 40 100 40")
  expect(alongLine([0, 0], [100, 40], 0)).toEqual([0, 0])
  expect(alongLine([0, 0], [100, 40], 0.5)).toEqual([50, 20])
  expect(alongLine([0, 0], [100, 40], 1)).toEqual([100, 40])
})

test("in a card every row is still a finger high, and the graph is lower", () => {
  const input = {
    width: 340,
    areas: ["a", "b", "c", "d", "e", "f"],
    groups: ["g", "more"],
    parties: [{ id: "claude", zone: "outside" as const }],
  }
  const full = graphLayout(input)
  const card = graphLayout({ ...input, compact: true })
  expect([full.height, card.height]).toEqual([490, 454])
  expect(Math.min(...[...card.boxes.values()].map(({ h }) => h))).toBe(44)
})
