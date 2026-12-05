import { renderToStaticMarkup } from "react-dom/server"
import { expect, test } from "vitest"
import { TodayEventsCard } from "../components/today-events-card"
import { NOW } from "./fixtures/today"
import {
  degradedEventsReply,
  emptyEventsReply,
  eventsReply,
  openEventsReply,
  refusedEventsReply,
} from "./fixtures/today-events"

const BANNER = "Apple Calendar isn&#x27;t"
const ACCESS_COPY = "Allow calendar access in Eido Helper on the Mac."

const html = (data: Parameters<typeof TodayEventsCard>[0]["state"]): string =>
  renderToStaticMarkup(
    <TodayEventsCard state={data} now={NOW} onRetry={() => undefined} />
  )

test("when access is refused, only the banner shows, with the access copy", () => {
  const markup = html({ status: "ready", data: refusedEventsReply })
  expect(markup).toContain(BANNER)
  expect(markup).toContain(ACCESS_COPY)
  expect(markup).not.toContain("No events today.")
})

test.each([
  ["degraded", degradedEventsReply],
  ["open", openEventsReply],
])("a %s calendar shows the banner without the access copy", (_cause, data) => {
  const markup = html({ status: "ready", data })
  expect(markup).toContain(BANNER)
  expect(markup).not.toContain(ACCESS_COPY)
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
    data: { ...refusedEventsReply, events: eventsReply.events },
  })
  expect(markup).toContain(BANNER)
  expect(markup).not.toContain("Lorem ipsum dolor")
})
