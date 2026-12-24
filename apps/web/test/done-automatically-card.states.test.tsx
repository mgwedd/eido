// @vitest-environment happy-dom
import { DoneAutomaticallySection } from "../components/done-automatically-card"
import { entry } from "./fixtures/activity"
import { describeStates } from "./render-states"

const noop = () => undefined
const card =
  (state: Parameters<typeof DoneAutomaticallySection>[0]["state"]) => () => (
    <DoneAutomaticallySection
      state={state}
      onRetry={noop}
      onUndoSettled={noop}
    />
  )

const auto = (seq: number, undo: "available" | "done") =>
  entry(seq, {
    displayActor: "auto",
    actor: "policy",
    action: "email.markRead",
    undo,
  })

describeStates("My day: done on its own", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading what eido did on its own…",
  },
  {
    state: "empty",
    render: card({ status: "ready", entries: [], runs: [] }),
    role: "status",
    message: "Nothing done on its own yet.",
  },
  {
    state: "empty (only actions with no undo)",
    render: card({
      status: "ready",
      entries: [entry(3, { displayActor: "auto", undo: "none" })],
      runs: [],
    }),
    role: "status",
    message: "Nothing done on its own yet.",
  },
  {
    state: "populated, undone",
    render: card({ status: "ready", entries: [auto(2, "done")], runs: [] }),
    role: "status",
    message: "Undone",
  },
  {
    state: "gate unreachable",
    render: card({ status: "offline" }),
    role: "alert",
    message: "Couldn't load what eido did on its own.",
  },
  {
    state: "error",
    render: card({ status: "error" }),
    role: "alert",
    message: "Couldn't load what eido did on its own.",
  },
])
