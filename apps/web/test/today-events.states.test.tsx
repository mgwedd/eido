// @vitest-environment happy-dom
import { TodayEventsCard } from "../components/today-events-card"
import { NOW } from "./fixtures/today"
import {
  degradedEventsReply,
  emptyEventsReply,
  eventsReply,
  openEventsReply,
  refusedEventsReply,
} from "./fixtures/today-events"
import { describeStates } from "./render-states"

const card = (state: Parameters<typeof TodayEventsCard>[0]["state"]) => () => (
  <TodayEventsCard state={state} now={NOW} onRetry={() => undefined} />
)

describeStates("Today: events", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading today's events…",
  },
  {
    state: "empty",
    render: card({ status: "ready", data: emptyEventsReply }),
    role: "status",
    message: "No events today.",
  },
  {
    state: "populated",
    render: card({ status: "ready", data: eventsReply }),
    role: "status",
    message: "3 events today",
  },
  {
    // All day first, then by start; times in the reply's zone (Europe/Berlin, UTC+2).
    state: "populated, in start order",
    render: card({ status: "ready", data: eventsReply }),
    role: "status",
    selector: "ul",
    message:
      "All dayAdipiscing elit09:30–10:15Sit amet consectetur14:00–15:00Lorem ipsum dolor",
  },
  {
    state: "not connected: access refused",
    render: card({ status: "ready", data: refusedEventsReply }),
    role: "status",
    message:
      "Apple Calendar isn't available. Allow calendar access in Eido Helper on the Mac.",
  },
  {
    state: "not connected: degraded",
    render: card({ status: "ready", data: degradedEventsReply }),
    role: "status",
    message: "Apple Calendar isn't responding right now.",
  },
  {
    state: "not connected: breaker open",
    render: card({ status: "ready", data: openEventsReply }),
    role: "status",
    message:
      "Apple Calendar isn't responding. Eido has paused reading it after repeated failures.",
  },
  {
    state: "error",
    render: card({ status: "error" }),
    role: "alert",
    message: "Couldn't load today's events.",
  },
])
