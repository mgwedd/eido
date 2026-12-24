// @vitest-environment happy-dom
import { vi } from "vitest"
import {
  MessagesReview,
  MessagesReviewView,
  type MessagesReviewState,
} from "../components/messages-review-view"
import { MESSAGES_FAILURES } from "@/lib/messages-conversations"
import { clearMessagesDraft, saveMessagesDraft } from "@/lib/messages-draft"
import {
  data,
  now,
  pendingDraft,
  preparedAllowlist,
  ruleDraft,
} from "./fixtures/messages"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const reviewed = (asked = pendingDraft) => ({
  data,
  list: preparedAllowlist(asked),
  strength: "passkey" as const,
})

const fewer = () => ({
  ...reviewed({ conversations: ["chat-sam"] }),
  strength: "tap" as const,
})

const body = (state: MessagesReviewState) => () => (
  <MessagesReview
    state={state}
    label="passkey"
    reachable
    now={now}
    onSign={() => undefined}
    onCancel={() => undefined}
    onDone={() => undefined}
  />
)

/** The review page for a kept draft against a gate that cannot be reached. */
function unreachableGate() {
  saveMessagesDraft(pendingDraft)
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new TypeError("network")))
  )
  return <MessagesReviewView />
}

describeStates("Messages review", [
  {
    state: "preparing",
    render: body({ status: "preparing" }),
    role: "status",
    selector: '[role="status"][aria-label="Preparing the change"]',
    message: null,
  },
  {
    state: "review",
    render: body({ status: "review", refused: false, ...reviewed() }),
    role: "status",
    message: "Nothing changes until you sign.",
  },
  {
    state: "review with the rule",
    render: body({
      status: "review",
      refused: false,
      ...reviewed(ruleDraft),
    }),
    role: "status",
    message: "Nothing changes until you sign.",
  },
  {
    state: "waiting",
    render: body({ status: "waiting", ...reviewed() }),
    role: "status",
    message: "Waiting for your passkey…",
  },
  {
    state: "refused",
    render: body({ status: "review", refused: true, ...reviewed() }),
    role: "alert",
    message:
      "The passkey was not accepted Nothing changed. Sign again to apply the choice.",
  },
  {
    state: "in use",
    render: body({ status: "done", ...reviewed() }),
    role: "status",
    message: "Your choice is in use.",
  },
  {
    state: "review of a choice that opens no more",
    render: body({ status: "review", refused: false, ...fewer() }),
    role: "status",
    message: "Nothing more opens, so no passkey is needed.",
  },
  {
    state: "nothing to review",
    render: body({ status: "empty" }),
    role: "status",
    message: "There is no change to review.",
  },
  {
    state: "failed",
    render: body({
      status: "failed",
      message: MESSAGES_FAILURES.mismatch,
      unreachable: false,
    }),
    role: "alert",
    message:
      "The list the gate prepared does not match the list asked for. Nothing was signed.",
  },
  {
    state: "gate unreachable",
    render: unreachableGate,
    settle: async (container) => {
      await waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the review never reported the gate unreachable"
      )
      clearMessagesDraft()
    },
    role: "alert",
    message: "Can't reach the Messages reader on the Mac. Nothing was changed.",
  },
])
