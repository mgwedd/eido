// @vitest-environment happy-dom
import type { ProposalState } from "../components/ask-reply"
import type { TurnState } from "../lib/chat-log"
import { AskScreenAt } from "./ask-screen"
import { answered, noMatch, refused, truncated } from "./fixtures/ask"
import { describeStates } from "./render-states"

function render(
  turn?: TurnState,
  proposals: Record<number, ProposalState> = {}
) {
  return (
    <AskScreenAt
      turns={turn === undefined ? [] : [turn]}
      actions={{ proposals, busy: turn?.status === "running" }}
    />
  )
}
const dropped = (
  check: Extract<TurnState, { status: "dropped" }>["check"]
): TurnState => ({
  status: "dropped",
  question: "Find invoice",
  askedAt: 0,
  check,
})
describeStates("Ask designed states", [
  {
    state: "idle",
    render: () => render(),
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
    message: "eido may not have read everything for this.",
  },
  {
    state: "error: the model is not answering",
    render: () =>
      render({ status: "error", question: "Find invoice", reason: "busy" }),
    role: "alert",
    message: "The AI model is not answering. Check the Mac.Retry",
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
      "This may have gone through. Look at What eido did before you ask again.",
  },
  {
    state: "error: anything else",
    render: () =>
      render({ status: "error", question: "Find invoice", reason: "other" }),
    role: "alert",
    message: "eido couldn't answer this.Retry",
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
      "Connection dropped. eido is still working on it.Check againAsk again",
  },
  {
    state: "connection dropped: core never got the question",
    render: () => render(dropped("missing")),
    role: "alert",
    message: "Connection dropped. eido never got this question.Ask again",
  },
  {
    state: "connection dropped: no answer long after",
    render: () => render(dropped("unanswered")),
    role: "alert",
    message: "Connection dropped. No answer came.Check againAsk again",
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
        { 0: { status: "proposed", opens: "waiting" } }
      ),
    role: "status",
    message: "Proposed Waiting for you",
  },
  {
    state: "follow-up failed",
    render: () =>
      render(
        { status: "ready", question: "Find invoice", result: answered },
        { 0: { status: "error" } }
      ),
    role: "alert",
    message: "Not sure this went through. Check before you ask again.",
  },
])
