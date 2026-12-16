// @vitest-environment happy-dom
import { LeaningsScreen, type LeaningsState } from "../components/ask-leanings"
import { counted, uncounted } from "./fixtures/ask-leanings"
import { describeStates } from "./render-states"

function render(
  state: LeaningsState,
  extra: Partial<Parameters<typeof LeaningsScreen>[0]> = {}
) {
  return (
    <LeaningsScreen
      state={state}
      now={new Date("2030-12-16T10:00:00Z")}
      onBack={() => {}}
      onRetry={() => {}}
      onAskReset={() => {}}
      onCancelReset={() => {}}
      onConfirmReset={() => {}}
      {...extra}
    />
  )
}

describeStates("Ask leanings designed states", [
  {
    state: "loading",
    render: () => render({ status: "loading" }),
    role: "status",
    message: null,
  },
  {
    state: "empty",
    render: () => render({ status: "ready", value: uncounted }),
    role: "status",
    message: "No questions counted yet",
  },
  {
    state: "confirm",
    render: () =>
      render({ status: "ready", value: counted }, { confirming: true }),
    role: "status",
    message:
      "Reset leanings?Counts start again from now. Your conversations are kept.CancelReset leanings",
  },
  {
    state: "reset done",
    render: () =>
      render({ status: "ready", value: uncounted }, { notice: "reset" }),
    role: "status",
    message: "Leanings reset. Counting from now.",
  },
  {
    state: "load failed",
    render: () => render({ status: "error" }),
    role: "alert",
    message: "Couldn't load leanings. Try again.Retry",
  },
  {
    state: "reset failed",
    render: () =>
      render({ status: "ready", value: counted }, { notice: "reset-failed" }),
    role: "alert",
    message: "Couldn't reset leanings. They are unchanged.",
  },
])
