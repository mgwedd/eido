// @vitest-environment happy-dom
import { NeedsYouSection } from "../components/needs-you"
import { failedRow, unknownRow } from "./fixtures/exec-outcome"
import { NOW, pendingIntents } from "./fixtures/today"
import { describeStates } from "./render-states"

const card = (state: Parameters<typeof NeedsYouSection>[0]["state"]) => () => (
  <NeedsYouSection state={state} now={NOW} onRetry={() => undefined} />
)

describeStates("My day: needs you", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading what needs you…",
  },
  {
    state: "empty",
    render: card({ status: "ready", intents: [], waiting: 0, notRun: [] }),
    role: "status",
    message: "Nothing waiting for you.",
  },
  {
    state: "populated",
    render: card({
      status: "ready",
      intents: [...pendingIntents],
      waiting: pendingIntents.length,
      notRun: [],
    }),
    role: "status",
    message: "2 items need you",
  },
  {
    state: "changes that did not go through count as one item",
    render: card({
      status: "ready",
      intents: [...pendingIntents],
      waiting: pendingIntents.length,
      notRun: [failedRow, unknownRow],
    }),
    role: "status",
    message: "3 items need you",
  },
  {
    state: "whether changes went through is not known",
    render: card({ status: "ready", intents: [], waiting: 0, notRun: null }),
    role: "alert",
    message: "Couldn't check whether your changes went through.",
  },
  {
    state: "error",
    render: card({ status: "error" }),
    role: "alert",
    message: "Couldn't load what needs you.",
  },
])
