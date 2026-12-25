// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"
import type { CoreApiTodayEvents } from "@eido/schemas"
import { TodayEvents } from "../components/today-events-card"
import type { PendingIntent } from "../lib/today"
import { NOW, pendingIntents } from "./fixtures/today"
import {
  emptyEventsReply,
  eventsReply,
  refusedEventsReply,
} from "./fixtures/today-events"
import { linksOf } from "./sections"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function show(
  data: CoreApiTodayEvents,
  size: "card" | "full",
  now = NOW,
  intents: PendingIntent[] = []
) {
  act(() =>
    root.render(
      <TodayEvents
        intents={intents}
        state={{ status: "ready", data }}
        now={now}
        size={size}
        onRetry={() => undefined}
      />
    )
  )
}

/** Events of half an hour each, from the given UTC hours of the fixture's day. */
const atHours = (...hours: number[]): CoreApiTodayEvents => ({
  ...eventsReply,
  events: hours.map((hour) => ({
    id: `evt-${String(hour)}`,
    title: `Lorem ${String(hour)}`,
    start: `2026-10-18T${String(hour).padStart(2, "0")}:00:00.000Z`,
    end: `2026-10-18T${String(hour).padStart(2, "0")}:30:00.000Z`,
    allDay: false,
  })),
})
const rows = () =>
  [...container.querySelectorAll("ol li")].map(
    (li) =>
      li.querySelector("[title], button > span span")?.textContent ?? "now"
  )
const press = (label: string) =>
  act(() =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent?.startsWith(label))
      ?.click()
  )

test("a card starts at now: what is over is one line that opens", () => {
  show(atHours(6, 7, 8, 14), "card")
  expect(rows()).toEqual(["3 earlier", "now", "Lorem 14"])
  expect(container.textContent).toContain("Lorem 6, Lorem 7, Lorem 8")
  press("3 earlier")
  expect(rows()).toEqual([
    "3 earlier",
    "Lorem 6",
    "Lorem 7",
    "Lorem 8",
    "now",
    "Lorem 14",
  ])
  press("3 earlier")
  expect(rows()).toHaveLength(3)
})

test("a long day says how many more there are and opens them at full size", () => {
  const long = atHours(13, 14, 15, 16, 17, 18, 19, 20)
  show(long, "card")
  expect(rows()).toHaveLength(7)
  expect(linksOf(container)).toEqual([["2 more today", "/?open=day&full=1"]])
  show(long, "full")
  expect(rows()).toHaveLength(9)
  expect(linksOf(container)).toEqual([])
})

test("full size keeps what is over in its place, quieter", () => {
  show(atHours(6, 8, 14), "full")
  expect(rows()).toEqual(["Lorem 6", "Lorem 8", "now", "Lorem 14"])
  expect(
    [...container.querySelectorAll("rect")].map((bar) =>
      bar.getAttribute("data-mark")
    )
  ).toEqual(["past", "past", "so"])
})

test("a day with nothing on it is a line at rest, with nothing waiting or stopped", () => {
  show(emptyEventsReply, "card")
  expect(container.textContent).toBe("Nothing on your calendar today.")
  expect(
    [...container.querySelectorAll("[data-mark]")].map((mark) =>
      mark.getAttribute("data-mark")
    )
  ).toEqual(["so"])
  expect(container.querySelector(".border-dashed")).toBeNull()
})

test("several all-day events are one line that opens", () => {
  const allDay = {
    ...eventsReply.events[2],
    allDay: true,
  }
  show(
    {
      ...eventsReply,
      events: ["A", "B", "C"].map((title) => ({ ...allDay, id: title, title })),
    },
    "card"
  )
  expect(container.querySelector("ul")).toBeNull()
  expect(container.querySelector("ol")).toBeNull()
  press("3 all day")
  expect(container.querySelectorAll("ul li")).toHaveLength(3)
  press("3 all day")
  expect(container.querySelector("ul")).toBeNull()
})

test("after the owner's midnight a day read before it has no now", () => {
  show(atHours(6, 14), "full", new Date("2026-10-18T22:30:00.000Z"))
  expect(rows()).toEqual(["Lorem 6", "Lorem 14"])
  expect(container.querySelector('[aria-current="time"]')).toBeNull()
})

test("an unavailable calendar leads to its connection and hides events core still has", () => {
  show({ ...refusedEventsReply, events: [...eventsReply.events] }, "card")
  expect(container.textContent).not.toContain("Lorem ipsum dolor")
  expect(linksOf(container)).toEqual([
    ["Open", "/?open=connections&connector=apple-eventkit"],
  ])
})

test("an event that is only proposed is dashed and opens its approval", () => {
  const proposed = (
    id: string,
    title: string,
    start: string,
    end: string,
    allDay: boolean
  ): PendingIntent => ({
    ...pendingIntents[0],
    id,
    kind: "apple.event_create",
    title,
    event: { start, end, allDay },
  })
  show(emptyEventsReply, "card", NOW, [
    proposed(
      "i-call",
      "Call",
      "2026-10-18T14:00:00.000Z",
      "2026-10-18T14:30:00.000Z",
      false
    ),
    proposed(
      "i-trip",
      "Trip",
      "2026-10-18T00:00:00Z",
      "2026-10-19T00:00:00Z",
      true
    ),
    pendingIntents[1],
  ])
  expect(linksOf(container)).toEqual([
    ["Trip, waits for you", "/?open=waiting&intent=i-trip"],
    [
      "Call4:00, 4:00 PM to 4:30 PM, waits for you",
      "/?open=waiting&intent=i-call",
    ],
  ])
  expect(
    [...container.querySelectorAll("rect")].map((bar) =>
      bar.getAttribute("data-mark")
    )
  ).toEqual(["waits"])
})
