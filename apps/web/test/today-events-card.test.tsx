import { renderToStaticMarkup } from "react-dom/server"
import { expect, test } from "vitest"
import { TodayEventsCard } from "../components/today-events-card"
import { NOW } from "./fixtures/today"
import {
  emptyEventsReply,
  eventsReply,
  unavailableEventsReply,
} from "./fixtures/today-events"

const BANNER = "Apple Calendar isn&#x27;t available."

const html = (data: Parameters<typeof TodayEventsCard>[0]["state"]): string =>
  renderToStaticMarkup(
    <TodayEventsCard state={data} now={NOW} onRetry={() => undefined} />
  )

test("when core reports Apple Calendar unavailable, only the banner shows", () => {
  const markup = html({ status: "ready", data: unavailableEventsReply })
  expect(markup).toContain(BANNER)
  expect(markup).not.toContain("No events today.")
})

test("an empty day on an available calendar shows no banner", () => {
  const markup = html({ status: "ready", data: emptyEventsReply })
  expect(markup).toContain("No events today.")
  expect(markup).not.toContain(BANNER)
})

test("a day with events shows them and no banner", () => {
  const markup = html({ status: "ready", data: eventsReply })
  expect(markup).toContain("Lorem ipsum dolor")
  expect(markup).not.toContain(BANNER)
})

test("loading and error show no banner", () => {
  expect(html({ status: "loading" })).not.toContain(BANNER)
  expect(html({ status: "error" })).not.toContain(BANNER)
})

test("an unavailable calendar hides events core still has indexed", () => {
  const markup = html({
    status: "ready",
    data: { ...eventsReply, appleCalendarAvailable: false },
  })
  expect(markup).toContain(BANNER)
  expect(markup).not.toContain("Lorem ipsum dolor")
})
