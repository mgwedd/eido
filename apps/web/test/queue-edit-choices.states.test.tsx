// @vitest-environment happy-dom
import { QueueEditForm } from "../components/queue-edit-sheet"
import {
  EMAIL_PAYLOAD,
  EVENT_PAYLOAD,
  MOVE_PAYLOAD,
} from "./fixtures/edit-choices"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const form = (payload: string) => () => (
  <QueueEditForm
    intentId="intent-a"
    kind="email.send"
    payload={payload}
    strength="passkey"
    busy={false}
    refusal={null}
    onSubmit={() => undefined}
    onCancel={() => undefined}
  />
)

// The pickers' own live regions on the Queue design's Edit before approving board: the options
// loading, and the options failing to load. Ready has no region; queue-edit-pickers.test.tsx
// covers it.
describeStates("queue edit pickers", [
  {
    state: "calendars loading",
    render: form(EVENT_PAYLOAD),
    role: "status",
    selector: '[role="status"]',
    message: "Loading calendar options",
  },
  {
    state: "calendars unreachable",
    render: form(EVENT_PAYLOAD),
    fetch: { kind: "network-failure" },
    settle: (container) =>
      waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the calendar error did not show"
      ),
    role: "alert",
    message: "Could not load the calendar options. The current value is kept.",
  },
  {
    state: "accounts loading",
    render: form(EMAIL_PAYLOAD),
    role: "status",
    message: "Loading account options",
  },
  {
    state: "accounts unreachable",
    render: form(EMAIL_PAYLOAD),
    fetch: { kind: "network-failure" },
    settle: (container) =>
      waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the account error did not show"
      ),
    role: "alert",
    message: "Could not load the account options. The current value is kept.",
  },
  {
    state: "folders refused",
    render: form(MOVE_PAYLOAD),
    fetch: { kind: "response", status: 503 },
    settle: (container) =>
      waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the folder error did not show"
      ),
    role: "alert",
    message: "Could not load the folder options. The current value is kept.",
  },
])
