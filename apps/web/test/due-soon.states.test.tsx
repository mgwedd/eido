// @vitest-environment happy-dom
import { DueSoonSection } from "../components/due-soon-card"
import { NOW } from "./fixtures/today"
import { describeStates } from "./render-states"

const card = (state: Parameters<typeof DueSoonSection>[0]["state"]) => () => (
  <DueSoonSection
    state={state}
    now={NOW}
    activeEntity="all"
    onSelectEntity={() => undefined}
    onRetry={() => undefined}
  />
)

describeStates("My day: due soon", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading what is due…",
  },
  {
    state: "empty",
    render: card({ status: "ready", entries: [], entities: [] }),
    role: "status",
    message: "Nothing due in the next 90 days.",
  },
  {
    state: "error",
    render: card({ status: "error" }),
    role: "alert",
    message: "Couldn't load what is due.",
  },
])
