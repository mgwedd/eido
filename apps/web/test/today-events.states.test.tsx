// @vitest-environment happy-dom
import { TodayEvents } from "../components/today-events-card"
import { NOW } from "./fixtures/today"
import {
  degradedEventsReply,
  emptyEventsReply,
  eventsReply,
  openEventsReply,
  refusedEventsReply,
} from "./fixtures/today-events"
import { describeStates } from "./render-states"

type State = Parameters<typeof TodayEvents>[0]["state"]
const events =
  (state: State, size: "card" | "full" = "card") =>
  () => (
    <TodayEvents
      state={state}
      now={NOW}
      size={size}
      onRetry={() => undefined}
    />
  )

describeStates("My day: events", [
  {
    state: "loading",
    render: events({ status: "loading" }),
    role: "status",
    message: "Loading today's events…",
  },
  {
    state: "empty",
    render: events({ status: "ready", data: emptyEventsReply }),
    role: "status",
    message: "Nothing on your calendar today.",
  },
  {
    state: "populated",
    render: events({ status: "ready", data: eventsReply }),
    role: "status",
    message: "3 events today",
  },
  {
    // Now is 14:00 in the reply's zone (Europe/Berlin, UTC+2): the afternoon event has just begun.
    state: "populated, in the order of the day with now among it",
    render: events({ status: "ready", data: eventsReply }),
    role: "status",
    selector: "ol",
    message:
      "Sit amet consectetur9:30, 9:30 AM to 10:15 AM, overLorem ipsum dolor2:00, 2:00 PM to 3:00 PMNow, 2:00 PM",
  },
  {
    state: "full size shows when each event ends",
    render: events({ status: "ready", data: eventsReply }, "full"),
    role: "status",
    selector: "ol li",
    message: "Sit amet consectetur9:30–10:15, 9:30 AM to 10:15 AM, over",
  },
  {
    state: "all day, above the line",
    render: events({ status: "ready", data: eventsReply }),
    role: "status",
    selector: "ul[aria-label='All day']",
    message: "Adipiscing elitAll day",
  },
  {
    state: "not connected: access refused",
    render: events({ status: "ready", data: refusedEventsReply }),
    role: "status",
    message:
      "Apple Calendar isn't available. Allow calendar access in Eido Helper on the Mac.",
  },
  {
    state: "not connected: degraded",
    render: events({ status: "ready", data: degradedEventsReply }),
    role: "status",
    message: "Apple Calendar isn't responding right now.",
  },
  {
    state: "not connected: breaker open",
    render: events({ status: "ready", data: openEventsReply }),
    role: "status",
    message:
      "Apple Calendar isn't responding. eido has paused reading it after repeated failures.",
  },
  {
    state: "error",
    render: events({ status: "error" }),
    role: "alert",
    message: "Couldn't load today's events.",
  },
])
