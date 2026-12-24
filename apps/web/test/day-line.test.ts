import { describe, expect, test } from "vitest"
import {
  cardDay,
  drawDay,
  foldRuns,
  orderDay,
  type DayDrawing,
  type DayItem,
  type DayMoment,
} from "../lib/day-line"
import type { DayEvent } from "../lib/today-events"

/** A moment on one invented day, from "10:30". */
const at = (clock: string) => Date.parse(`2026-10-18T${clock}:00.000Z`)

/** "Lorem 10:00 11:00" becomes an event called Lorem from ten to eleven; "Lorem?" is only proposed. */
function events(...lines: string[]): DayEvent[] {
  return lines.map((line) => {
    const [name = "", start = "", end = start] = line.split(" ")
    const title = name.replace("?", "")
    return {
      ...(name === title ? {} : { intentId: `intent ${title}` }),
      id: title,
      title,
      start: new Date(at(start)).toISOString(),
      end: new Date(at(end)).toISOString(),
      allDay: false,
    }
  })
}

const NOON = at("12:00")
const day = (...lines: string[]) => orderDay(events(...lines), NOON)
const names = (list: readonly DayMoment[]) => list.map(({ id }) => id)
/** Each item as its event's name, or the names in a fold between brackets. */
const said = (items: readonly DayItem[]) =>
  items.map((item) =>
    item.kind === "event" ? item.event.id : `[${names(item.events).join(" ")}]`
  )
const rowsOf = (drawing: DayDrawing) =>
  drawing.rows.map((row) =>
    row.kind === "event"
      ? row.event.id
      : row.kind === "now"
        ? "now"
        : `fold ${row.open ? "open" : "shut"}`
  )
const barOf = (drawing: DayDrawing, id: string) => {
  const bar = drawing.bars.find(({ key }) => key.startsWith(`${id} `))
  if (bar === undefined) throw new Error(`no bar for ${id}`)
  return bar
}
const draw = (lines: string[], now: number | null = null) =>
  drawDay(foldRuns(day(...lines), now ?? 0), now)

describe("orderDay", () => {
  test("by start, and of two that start together the longer first", () => {
    expect(
      names(day("Late 15:00 16:00", "Short 09:00 09:30", "Long 09:00 11:00"))
    ).toEqual(["Long", "Short", "Late"])
  })

  test("an event is over from the moment it ends", () => {
    expect(
      day("Over 11:00 12:00", "On 11:30 12:01", "Next 12:00 13:00").map(
        ({ past }) => past
      )
    ).toEqual([true, false, false])
  })

  test("one that ends before it starts has no length", () => {
    const [event] = day("Odd 14:00 13:00")
    expect(event).toMatchObject({ start: at("14:00"), end: at("14:00") })
  })
})

describe("foldRuns", () => {
  test("three short events back to back are one group", () => {
    expect(
      said(
        foldRuns(
          day(
            "A 13:00 13:20",
            "B 13:20 13:45",
            "C 13:55 14:30",
            "D 16:00 17:00"
          ),
          NOON
        )
      )
    ).toEqual(["[A B C]", "D"])
  })

  test.each([
    ["two are not enough", ["A 13:00 13:20", "B 13:20 13:45"]],
    [
      "a gap over ten minutes parts them",
      ["A 13:00 13:20", "B 13:20 13:45", "C 13:56 14:30"],
    ],
    [
      "a long one parts them",
      ["A 13:00 13:20", "B 13:20 14:06", "C 14:06 14:30", "D 14:30 14:45"],
    ],
    [
      "two at once are never folded",
      ["A 13:00 13:20", "B 13:20 13:45", "C 13:40 14:00", "D 14:00 14:10"],
    ],
    [
      "the run going on now stays open",
      ["A 11:40 11:55", "B 11:55 12:15", "C 12:15 12:30"],
    ],
    [
      "a proposed one is never folded away",
      ["A 13:00 13:20", "B? 13:20 13:45", "C 13:45 14:00"],
    ],
  ])("%s", (_, lines) => {
    expect(said(foldRuns(day(...lines), NOON))).toEqual(
      lines.map((line) => line.split(" ")[0]?.replace("?", ""))
    )
  })

  test("a run that ends as now begins is over, and folds", () => {
    expect(
      said(
        foldRuns(day("A 11:00 11:20", "B 11:20 11:40", "C 11:40 12:00"), NOON)
      )
    ).toEqual(["[A B C]"])
  })
})

describe("cardDay", () => {
  test("what is over is one line, and what is left out is counted", () => {
    const { items, more } = cardDay(
      day(
        "A 08:00 09:00",
        "B 09:00 10:00",
        "C 11:30 13:00",
        "D 14:00 15:00",
        "E 16:00 16:20",
        "F 16:20 16:40",
        "G 16:40 17:00",
        "H 19:00 20:00"
      ),
      NOON,
      2
    )
    expect(said(items)).toEqual(["[A B]", "C", "D"])
    expect(items[0]).toMatchObject({ earlier: true, id: "earlier" })
    // Three in the group that did not fit, and one more.
    expect(more).toBe(4)
  })

  test("a proposed event whose time has passed still waits in sight", () => {
    expect(
      said(
        cardDay(
          day("A 08:00 09:00", "B 09:00 10:00", "C? 10:00 11:00"),
          NOON,
          6
        ).items
      )
    ).toEqual(["[A B]", "C"])
  })

  test("one thing that is over keeps its own line", () => {
    expect(
      said(cardDay(day("A 08:00 09:00", "B 14:00 15:00"), NOON, 6).items)
    ).toEqual(["A", "B"])
  })

  test("one thing that is over never hides one that is coming", () => {
    const { items, more } = cardDay(
      day("A 08:00 09:00", "B 14:00 15:00", "C 16:00 17:00"),
      NOON,
      2
    )
    expect(said(items)).toEqual(["A", "B", "C"])
    expect(more).toBe(0)
  })

  test("lines stay in the order of the day around a proposed event that has passed", () => {
    expect(
      said(
        cardDay(
          day("A? 08:00 09:00", "B 09:00 10:00", "C 14:00 15:00"),
          NOON,
          6
        ).items
      )
    ).toEqual(["A", "B", "C"])
  })
})

describe("drawDay", () => {
  test("events one after the other are on the line, each below the last", () => {
    const drawing = draw(["A 09:00 10:00", "B 14:00 16:00"])
    expect(rowsOf(drawing)).toEqual(["A", "B"])
    expect(drawing.tracks).toEqual([])
    expect(drawing.left).toBe(34)
    const [a, b] = [barOf(drawing, "A"), barOf(drawing, "B")]
    expect(a.x).toBe(b.x)
    expect(a.y + a.height).toBeLessThan(b.y)
  })

  test("events that overlap stand side by side, for as long as they overlap", () => {
    const drawing = draw(["A 09:00 11:00", "B 10:00 12:00"])
    const [a, b] = [barOf(drawing, "A"), barOf(drawing, "B")]
    expect(b.x - a.x).toBe(15)
    // A ends an hour after B begins: half way down B, whose two hours reach the bottom.
    expect(a.y + a.height).toBeGreaterThan(b.y)
    expect(a.y + a.height).toBeLessThan(b.y + b.height)
    expect(drawing.tracks).toHaveLength(1)
    expect(drawing.left).toBe(49)
  })

  test("a track is used again once it is free", () => {
    const drawing = draw(["A 09:00 12:00", "B 09:30 10:00", "C 10:00 11:00"])
    expect(barOf(drawing, "B").x).toBe(barOf(drawing, "C").x)
    expect(drawing.tracks).toHaveLength(1)
  })

  test("events that start together each have a track and a row", () => {
    const drawing = draw(["A 09:00 10:00", "B 09:00 10:00", "C 09:00 10:00"])
    expect(new Set(drawing.bars.map(({ x }) => x)).size).toBe(3)
    expect(new Set(drawing.rows.map(({ y }) => y)).size).toBe(3)
  })

  test("events that only touch do not overlap", () => {
    const drawing = draw(["A 09:00 10:00", "B 10:00 11:00"])
    expect(barOf(drawing, "A").x).toBe(barOf(drawing, "B").x)
  })

  test("an event with no length is a dot, alone or at the start of another", () => {
    const alone = barOf(draw(["A 09:00"]), "A")
    expect(alone.height).toBe(alone.width)
    const drawing = draw(["Dot 09:00", "Long 09:00 10:00"])
    expect(barOf(drawing, "Dot").x).toBeGreaterThan(barOf(drawing, "Long").x)
    expect(barOf(drawing, "Dot").height).toBe(10)
  })

  test("an event from yesterday into tomorrow holds the whole day beside it", () => {
    const long: DayEvent = {
      id: "Trip",
      title: "Trip",
      start: "2026-10-17T20:00:00.000Z",
      end: "2026-10-19T06:00:00.000Z",
      allDay: false,
    }
    const drawing = drawDay(
      foldRuns(
        orderDay(
          [...events("A 09:00 10:00", "B 20:00 23:30"), long],
          at("13:00")
        ),
        at("13:00")
      ),
      at("13:00")
    )
    expect(rowsOf(drawing)).toEqual(["Trip", "A", "now", "B"])
    const trip = barOf(drawing, "Trip")
    const last = barOf(drawing, "B")
    expect(trip.y + trip.height).toBeGreaterThan(last.y + last.height)
    expect(trip.y + trip.height).toBeLessThanOrEqual(drawing.height)
  })

  test("now is a row of its own between events, and inside one that is going on", () => {
    const between = draw(["A 09:00 10:00", "B 14:00 15:00"], NOON)
    expect(rowsOf(between)).toEqual(["A", "now", "B"])
    const during = draw(["A 09:00 13:00", "B 14:00 15:00"], NOON)
    expect(rowsOf(during)).toEqual(["A", "now", "B"])
    const a = barOf(during, "A")
    const y = during.now?.y ?? 0
    expect(y).toBeGreaterThan(a.y)
    expect(y).toBeLessThan(a.y + a.height)
    // Between events, the one that is over ends above now.
    const over = barOf(between, "A")
    expect(over.y + over.height).toBeLessThan(between.now?.y ?? 0)
  })

  test("now comes first before the day begins, last after it, and is absent on another day", () => {
    expect(rowsOf(draw(["A 14:00 15:00"], NOON))).toEqual(["now", "A"])
    expect(rowsOf(draw(["A 09:00 10:00"], NOON))).toEqual(["A", "now"])
    const other = draw(["A 09:00 10:00"], null)
    expect(rowsOf(other)).toEqual(["A"])
    expect(other.now).toBeNull()
  })

  test("a fold is one row of beads, and opens to its events", () => {
    const items = foldRuns(
      day("A 13:00 13:10", "B 13:10 13:40", "C 13:40 13:50"),
      NOON
    )
    const shut = drawDay(items, NOON)
    expect(rowsOf(shut)).toEqual(["now", "fold shut"])
    expect(shut.bars).toHaveLength(3)
    expect(shut.brackets).toHaveLength(1)
    // B is three times as long as A.
    expect(shut.bars[1]?.height).toBeCloseTo((shut.bars[0]?.height ?? 0) * 3)
    const open = drawDay(items, NOON, new Set(["run A"]))
    expect(rowsOf(open)).toEqual(["now", "fold open", "A", "B", "C"])
    expect(open.brackets).toEqual([])
    expect(open.height).toBeGreaterThan(shut.height)
  })

  test("a fold of events with no length still has beads of a size", () => {
    const shut = drawDay(
      foldRuns(day("A 13:00", "B 13:00", "C 13:05"), NOON),
      0
    )
    expect(shut.bars.map(({ height }) => Number.isFinite(height))).toEqual([
      true,
      true,
      true,
    ])
  })

  test("what is over comes before now even when it began inside something going on", () => {
    const { items } = cardDay(
      day("Shift 08:00 17:00", "A 09:00 10:00", "B 10:00 11:00"),
      NOON,
      6
    )
    expect(rowsOf(drawDay(items, NOON))).toEqual(["fold shut", "Shift", "now"])
    expect(rowsOf(drawDay(items, NOON, new Set(["earlier"])))).toEqual([
      "fold open",
      "A",
      "B",
      "Shift",
      "now",
    ])
  })

  test("a long fold of what is over shows six beads", () => {
    const lines = Array.from(
      { length: 9 },
      (_, hour) => `E${String(hour)} 0${String(hour)}:00 0${String(hour)}:30`
    )
    const { items } = cardDay(day(...lines), NOON, 6)
    expect(drawDay(items, NOON).bars).toHaveLength(6)
  })

  test("thirty at once keep their rows apart and leave the titles their room", () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) => `E${String(i)} 13:${String(i).padStart(2, "0")} 18:00`
    )
    const drawing = draw(lines, NOON)
    expect(drawing.rows).toHaveLength(31)
    expect(drawing.left).toBeLessThanOrEqual(80)
    const tops = drawing.rows.map(({ y }) => y)
    expect(tops.every((y, i) => i === 0 || y - (tops[i - 1] ?? 0) >= 36)).toBe(
      true
    )
    const xs = drawing.bars.map(({ x }) => x)
    expect(new Set(xs).size).toBe(30)
    const [first, second] = drawing.bars
    expect((second?.x ?? 0) - (first?.x ?? 0)).toBeGreaterThan(
      first?.width ?? Infinity
    )
  })

  test("a proposed event is dashed, and so is a track that holds only proposed ones", () => {
    const drawing = draw([
      "Dentist 15:30 17:00",
      "Call? 16:00 16:30",
      "A 19:00 21:00",
      "B 19:30 20:00",
      "C? 20:00 20:30",
    ])
    expect(barOf(drawing, "Dentist").look).toBe("so")
    expect(barOf(drawing, "Call").look).toBe("waits")
    expect(drawing.tracks.map(({ waits }) => waits)).toEqual([true, false])
  })

  test("no bar runs past the drawing or upside down, whatever the day holds", () => {
    const lines = Array.from({ length: 40 }, (_, i) => {
      const start = (i * 37) % 1200
      const end = Math.min(1439, start + ((i * 53) % 190))
      const clock = (minute: number) =>
        `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`
      return `E${String(i)} ${clock(start)} ${clock(end)}`
    })
    const drawing = draw(lines, NOON)
    const wrong = drawing.bars.filter(
      ({ y, height }) => !(height > 0) || y < 0 || y + height > drawing.height
    )
    expect(wrong).toEqual([])
  })
})
