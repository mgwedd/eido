// @vitest-environment happy-dom
import { vi } from "vitest"
import {
  RequestScreen,
  type RequestOutcome,
  type RequestState,
} from "../components/request-box"
import {
  ambiguousReply,
  emptyReply,
  needsCalendarReply,
  needsChoiceWithoutChoiceReply,
  needsConnectorReply,
  needsReminderListReply,
  needsThingsListReply,
  proposedOne,
  proposedTwo,
  refusedReply,
  rejectedReply,
} from "./fixtures/proposals"
import { describeStates } from "./render-states"

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}))

function render(state: RequestState) {
  return (
    <RequestScreen
      state={state}
      text="Remind me to call the plumber"
      onText={() => {}}
      onSubmit={() => {}}
      onChoose={() => {}}
      onKeepAsTodo={() => {}}
    />
  )
}
const done = (outcome: RequestOutcome): RequestState => ({
  status: "done",
  outcome,
})

describeStates("Request box designed states", [
  {
    state: "proposing",
    render: () => render({ status: "proposing" }),
    role: "status",
    message: "Proposing…",
  },
  {
    state: "proposed two actions",
    render: () => render(done({ status: "answered", response: proposedTwo })),
    role: "status",
    message: "1 done · 1 sent to the Queue",
  },
  {
    state: "the local model is down, as Ask says it",
    render: () => render(done({ status: "model_down" })),
    role: "alert",
    message:
      "The local model is not responding. Check the Mac. Nothing was proposed.",
  },
  {
    state: "this hour's requests are used up",
    render: () => render(done({ status: "limited" })),
    role: "alert",
    message:
      "Eido has taken all the requests it can this hour. Nothing was proposed. Try again later.",
  },
  {
    state: "proposed one action",
    render: () => render(done({ status: "answered", response: proposedOne })),
    role: "status",
    message: "1 sent to the Queue",
  },
  {
    state: "proposed one action, its row",
    render: () => render(done({ status: "answered", response: proposedOne })),
    role: "status",
    selector: "li",
    message: "Email · SendSent to the Queue for your approvalActivity",
  },
  {
    state: "needs a mail connector",
    render: () =>
      render(done({ status: "answered", response: needsConnectorReply })),
    role: "status",
    message: "Which mail account should this email use?",
  },
  {
    state: "needs an Apple calendar",
    render: () =>
      render(done({ status: "answered", response: needsCalendarReply })),
    role: "status",
    message: "Which calendar should this event go on?",
  },
  {
    state: "needs an Apple reminders list",
    render: () =>
      render(done({ status: "answered", response: needsReminderListReply })),
    role: "status",
    message: "Which reminders list should this reminder go in?",
  },
  {
    state: "needs a Things list",
    render: () =>
      render(done({ status: "answered", response: needsThingsListReply })),
    role: "status",
    message: "Which Things list should this to-do go in?",
  },
  {
    state: "asked to choose with nothing to choose from",
    render: () =>
      render(
        done({ status: "answered", response: needsChoiceWithoutChoiceReply })
      ),
    role: "alert",
    message: "Couldn't send the request. Try again.",
  },
  {
    state: "email refused as ambiguous, its row",
    render: () =>
      render(done({ status: "answered", response: ambiguousReply })),
    role: "status",
    selector: "li",
    message:
      "Email · SendEido couldn't tell which mail connector to use for this email.Activity",
  },
  {
    state: "empty",
    render: () => render(done({ status: "answered", response: emptyReply })),
    role: "status",
    message: "Nothing to do. Eido found no action in that request.",
  },
  {
    state: "rejected",
    render: () => render(done({ status: "answered", response: rejectedReply })),
    role: "alert",
    message: "Eido couldn't turn that into an action. Try rewording it.",
  },
  {
    state: "refused",
    render: () => render(done({ status: "answered", response: refusedReply })),
    role: "alert",
    message:
      "That request is too long for Eido to read. Shorten it and try again.",
  },
  {
    state: "error",
    render: () => render(done({ status: "error" })),
    role: "alert",
    message: "Couldn't send the request. Try again.",
  },
  {
    state: "a change that may have been made",
    render: () => render(done({ status: "unconfirmed" })),
    role: "alert",
    message:
      "This may have gone through. Look at Activity before you ask again.",
  },
  {
    state: "gate unreachable",
    render: () => render(done({ status: "unreachable" })),
    role: "alert",
    message: "Can't reach Eido on the Mac. Nothing was proposed.",
  },
])
