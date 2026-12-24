// @vitest-environment happy-dom
import {
  AskScreen,
  type AskState,
  type ProposalState,
} from "../components/ask-view"
import type { AskTurn } from "../lib/ask"
import { answered, noMatch, refused, truncated } from "./fixtures/ask"
import { describeStates } from "./render-states"

function render(
  state: AskState,
  proposals: Record<number, ProposalState> = {},
  extra: { history?: readonly AskTurn[]; offline?: boolean } = {}
) {
  return (
    <AskScreen
      state={state}
      proposals={proposals}
      history={extra.history}
      offline={extra.offline ?? false}
      input=""
      busy={state.status === "running"}
      onInput={() => {}}
      onSubmit={() => {}}
      onRetry={() => {}}
      onCheck={() => {}}
      onCancel={() => {}}
      onPropose={() => {}}
      onSign={() => {}}
      onOpenSearch={() => {}}
      onOpenLeanings={() => {}}
    />
  )
}
const dropped = (
  check: Extract<AskState, { status: "dropped" }>["check"]
): AskState => ({
  status: "dropped",
  question: "Find invoice",
  askedAt: 0,
  check,
})
describeStates("Ask designed states", [
  {
    state: "idle",
    render: () => render({ status: "idle" }),
    role: "status",
    message: "Ask about your mail, calendar and files.",
  },
  {
    state: "running",
    render: () => render({ status: "running", question: "Find invoice" }),
    role: "status",
    message: "Thinking…",
  },
  {
    state: "streaming",
    render: () =>
      render({
        status: "running",
        question: "Find invoice",
        text: "The invoice was paid",
      }),
    role: "status",
    message: "Thinking…",
  },
  {
    state: "offline",
    render: () => render({ status: "idle" }, {}, { offline: true }),
    role: "alert",
    message: "Ask needs a connection to the Mac.",
  },
  {
    state: "answered",
    render: () =>
      render({ status: "ready", question: "Find invoice", result: answered }),
    role: "status",
    message: "read 1 of 12 matching messages in full",
  },
  {
    state: "no match",
    render: () =>
      render({ status: "ready", question: "Find late fee", result: noMatch }),
    role: "status",
    message: "read 0 of 0 matching messages in full",
  },
  {
    state: "refused",
    render: () =>
      render({ status: "ready", question: "Find late fee", result: refused }),
    role: "status",
    message: "read 0 of 0 matching messages in full",
  },
  {
    state: "possibly truncated",
    render: () =>
      render({ status: "ready", question: "Find invoice", result: truncated }),
    role: "alert",
    message:
      "The model may not have read all supplied context. Treat this answer with caution.",
  },
  {
    state: "error: the model is not answering",
    render: () =>
      render({ status: "error", question: "Find invoice", reason: "busy" }),
    role: "alert",
    message: "The local model is not responding. Check the Mac.Retry",
  },
  {
    state: "error: a change that may have been made",
    render: () =>
      render({
        status: "error",
        question: "Find invoice",
        reason: "unconfirmed",
      }),
    role: "alert",
    message:
      "This may have gone through. Look at Activity before you ask again.",
  },
  {
    state: "error: anything else",
    render: () =>
      render({ status: "error", question: "Find invoice", reason: "other" }),
    role: "alert",
    message: "Eido couldn't answer this. Try again.Retry",
  },
  {
    state: "connection dropped: looking for the answer",
    render: () => render(dropped("checking")),
    role: "status",
    message: "Connection dropped. Looking for the answer…",
  },
  {
    state: "connection dropped: core still has the question",
    render: () => render(dropped("working")),
    role: "status",
    message:
      "Connection dropped. Eido is still working on this.Check againAsk again",
  },
  {
    state: "connection dropped: core never got the question",
    render: () => render(dropped("missing")),
    role: "alert",
    message: "Connection dropped. Eido didn't get this question.Ask again",
  },
  {
    state: "connection dropped: no answer long after",
    render: () => render(dropped("unanswered")),
    role: "alert",
    message:
      "Connection dropped, and Eido hasn't answered this.Check againAsk again",
  },
  {
    state: "connection dropped: the Mac cannot be reached",
    render: () => render(dropped("unreachable")),
    role: "alert",
    message:
      "Connection dropped. Can't reach the Mac to look for the answer.Check againAsk again",
  },
  {
    state: "follow-up proposing",
    selector: '[aria-label="Follow-up proposals"] [role="status"]',
    render: () =>
      render(
        { status: "ready", question: "Find invoice", result: answered },
        { 0: { status: "proposing" } }
      ),
    role: "status",
    message: "Proposing…",
  },
  {
    state: "follow-up proposed",
    selector: '[aria-label="Follow-up proposals"] [role="status"]',
    render: () =>
      render(
        { status: "ready", question: "Find invoice", result: answered },
        { 0: { status: "proposed", href: "/queue" } }
      ),
    role: "status",
    message: "Proposed Open Queue",
  },
  {
    state: "follow-up failed",
    render: () =>
      render(
        { status: "ready", question: "Find invoice", result: answered },
        { 0: { status: "error" } }
      ),
    role: "alert",
    message:
      "Could not confirm the proposal. Check Activity before trying again.",
  },
])
