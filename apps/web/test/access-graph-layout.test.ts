import { describe, expect, test } from "vitest"
import {
  alongLine,
  graphLayout,
  lineEnds,
  lineGaps,
  linePath,
  lineWidth,
  fitsStacked,
  LIST_WIDTH,
  PORT,
  STACKED_WIDTH,
  stackedLines,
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

// Under STACKED_WIDTH there are no two sides; with text twice as large, that is twice as wide.
describe.each([
  [STACKED_WIDTH, 1],
  // A card on a phone.
  [356, 1],
  [400, 1],
  [559, 1],
  [640, 1],
  [760, 1],
  [1200, 1],
  [STACKED_WIDTH * 2, 2],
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
    width: 440,
    areas: ["a", "b", "c", "d", "e", "f"],
    groups: ["g", "more"],
    parties: [{ id: "claude", zone: "outside" as const }],
  }
  const full = graphLayout(input)
  const card = graphLayout({ ...input, compact: true })
  expect([full.height, card.height]).toEqual([490, 454])
  expect(Math.min(...[...card.boxes.values()].map(({ h }) => h))).toBe(44)
})

describe.each([
  [LIST_WIDTH, 1],
  [288, 1],
  [343, 1],
  [STACKED_WIDTH - 1, 1],
  [LIST_WIDTH * 1.5, 1.5],
])("stacked, at %i px wide with text %f times as large", (width, scale) => {
  const layout = graphLayout({ width, scale, areas, groups, parties })
  const box = (id: string) => {
    const found = layout.boxes.get(id)
    if (found === undefined) throw new Error(`no ${id}`)
    return found
  }

  test("no node covers another or leaves the stage, and each is a finger high", () => {
    expect(layout.stacked).toBe(true)
    expect(fitsStacked(width, scale, parties.length)).toBe(true)
    const boxes = [...layout.boxes.values()]
    boxes.forEach((one, i) => {
      expect(boxes.slice(i + 1).some((other) => overlap(one, other))).toBe(
        false
      )
      expect(one.x).toBeGreaterThanOrEqual(0)
      expect(one.x + one.w).toBeLessThanOrEqual(width)
      expect(one.y + one.h).toBeLessThanOrEqual(layout.height)
      expect(one.h).toBeGreaterThanOrEqual(44 * scale)
    })
  })

  test("even with every word of everything, the lines stay beside the column", () => {
    const drawn = stackedLines(
      [...areas, ...groups].map((id) => ({
        thing: box(id),
        party: box("claude"),
        see: 100,
        open: true,
      })),
      "thing"
    )
    const lanes = drawn.map(({ pipe }) => {
      const [, x, y] =
        /^M([\d.]+) ([\d.]+)a/.exec(pipe?.path ?? "")?.map(Number) ?? []
      return { x: x ?? 0, y: y ?? 0, width: pipe?.width ?? 0 }
    })
    lanes.forEach(({ x, y, width: wide }, i) => {
      // Each turns off to the right of those that go on below it.
      const next = lanes[i + 1]
      if (next !== undefined)
        expect(x - wide / 2).toBeGreaterThanOrEqual(next.x + next.width / 2)
      expect(x + wide / 2).toBeLessThanOrEqual(box("a1").x - 20)
      expect(x - wide / 2).toBeGreaterThanOrEqual(0)
      expect(y).toBeGreaterThanOrEqual(box("claude").y + box("claude").h)
    })
    expect(drawn.map(({ end }) => end.at[1])).toEqual(
      [...areas, ...groups].map((id) => box(id).y + box(id).h / 2)
    )
  })
})

test("stacked, a thing nobody gets has no line, only its cut end", () => {
  const layout = graphLayout({ width: 320, areas, groups, parties })
  const [thing, eido, claude] = ["a1", "eido", "claude"].map((id) =>
    layout.boxes.get(id)
  )
  if (thing === undefined || eido === undefined || claude === undefined)
    throw new Error("not placed")
  const [shut, open] = stackedLines(
    [
      { thing, party: eido, see: 0, open: false },
      { thing, party: claude, see: 5, open: true },
    ],
    "party"
  )
  expect(shut).toEqual({
    end: { at: [eido.x + eido.w / 2, eido.y + eido.h], down: true },
  })
  expect(open?.pipe?.path).toMatch(/^M237 48V/)
  expect(open?.pipe?.trunk).toBeUndefined()
})

test("more parties than a row holds are a list", () => {
  expect(fitsStacked(320, 1, 3)).toBe(true)
  expect(fitsStacked(320, 1, 4)).toBe(false)
  expect(fitsStacked(320, 1.5, 2)).toBe(false)
})
