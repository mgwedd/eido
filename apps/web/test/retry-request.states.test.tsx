// @vitest-environment happy-dom
import { vi } from "vitest"
import type { RequestOutcome, RequestState } from "../components/request-box"
import { RetryScreen } from "../components/retry-request"
import {
  ambiguousReply,
  needsCalendarReply,
  needsChoiceWithoutChoiceReply,
  needsConnectorReply,
  needsReminderListReply,
  proposedOne,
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
    <RetryScreen
      request="Email Sam the notes"
      state={state}
      onRetry={() => {}}
      onChoose={() => {}}
      onKeepAsTodo={() => {}}
    />
  )
}
const done = (outcome: RequestOutcome): RequestState => ({
  status: "done",
  outcome,
})

describeStates("Retry request designed states", [
  {
    state: "idle, the refused request with its button",
    render: () => render({ status: "idle" }),
    role: "status",
    selector: '[aria-label="Your request"]',
    message: "Email Sam the notes",
  },
  {
    state: "proposing",
    render: () => render({ status: "proposing" }),
    role: "status",
    message: "Proposing…",
  },
  {
    state: "needs a mail connector",
    render: () =>
      render(done({ status: "answered", response: needsConnectorReply })),
    role: "status",
    message: "Which mail account?",
  },
  {
    state: "needs an Apple calendar",
    render: () =>
      render(done({ status: "answered", response: needsCalendarReply })),
    role: "status",
    message: "Which calendar?",
  },
  {
    state: "needs an Apple reminders list",
    render: () =>
      render(done({ status: "answered", response: needsReminderListReply })),
    role: "status",
    message: "Which reminders list?",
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
    state: "proposed one action",
    render: () => render(done({ status: "answered", response: proposedOne })),
    role: "status",
    message: "Email · SendSent for your approvalDetails",
  },
  {
    state: "refused again by policy, its row",
    render: () =>
      render(done({ status: "answered", response: ambiguousReply })),
    role: "status",
    selector: "li",
    message:
      "Email · Sendeido couldn't tell which mail account to use.Details",
  },
  {
    state: "rejected",
    render: () => render(done({ status: "answered", response: rejectedReply })),
    role: "alert",
    message: "eido couldn't turn that into an action. Say it another way.",
  },
  {
    state: "error",
    render: () => render(done({ status: "error" })),
    role: "alert",
    message: "Couldn't send the request. Try again.",
  },
  {
    state: "gate unreachable",
    render: () => render(done({ status: "unreachable" })),
    role: "alert",
    message: "Can't reach eido on the Mac. Nothing was proposed.",
  },
])
