// @vitest-environment happy-dom
import { NeedsYouSection } from "../components/needs-you"
import { routineNeeds } from "../lib/today-routines"
import { failedRow, unknownRow } from "./fixtures/exec-outcome"
import { coreRoutines, gateRoutines, run } from "./fixtures/from-routines"
import { NOW, pendingIntents } from "./fixtures/today"
import { describeStates } from "./render-states"

type Props = Parameters<typeof NeedsYouSection>[0]
const NO_ROUTINES = {
  status: "ready",
  stopped: [],
  suggested: [],
} satisfies Props["routines"]
const card =
  (state: Props["state"], routines: Props["routines"] = NO_ROUTINES) =>
  () => (
    <NeedsYouSection
      state={state}
      routines={routines}
      now={NOW}
      onRetry={() => undefined}
      onRetryRoutines={() => undefined}
    />
  )
const nothing = {
  status: "ready",
  intents: [],
  waiting: 0,
  notRun: [],
} satisfies Props["state"]
/** One that could not do a step, and one that Claude suggests. */
const twoRoutines: Props["routines"] = {
  status: "ready",
  ...routineNeeds(
    gateRoutines(),
    coreRoutines([run({ at: NOW.toISOString() })]),
    NOW
  ),
}

describeStates("My day: needs you", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading what needs you…",
  },
  {
    state: "empty",
    render: card(nothing),
    role: "status",
    message: "Nothing waiting for you.",
  },
  {
    state: "nothing waits, and the routines are still being read",
    render: card(nothing, { status: "loading" }),
    role: "status",
    message: "Loading what needs you…",
  },
  {
    state: "approvals wait, and the routines are still being read",
    render: card(
      { ...nothing, intents: [...pendingIntents], waiting: 2 },
      { status: "loading" }
    ),
    role: "status",
    message: "2 items need you",
  },
  {
    state: "only routines ask for the owner",
    render: card(nothing, twoRoutines),
    role: "status",
    message: "2 items need you",
  },
  {
    state: "nothing waits, and how the routines ran is not known",
    render: card(nothing, { ...NO_ROUTINES, stopped: null }),
    role: "alert",
    message: "Couldn't check your routines.",
  },
  {
    state: "what waits is known, and what the routines ask is not",
    render: card(nothing, { status: "error" }),
    role: "alert",
    message: "Couldn't check your routines.",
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
