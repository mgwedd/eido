// @vitest-environment happy-dom
import { vi } from "vitest"
import {
  MessagesReviewBody,
  MessagesReviewView,
  type MessagesReviewState,
} from "../components/messages-review-view"
import {
  allowlistFrom,
  MESSAGES_FAILURES,
  reviewRows,
} from "@/lib/messages-conversations"
import { clearMessagesDraft, saveMessagesDraft } from "@/lib/messages-draft"
import { entries, pendingDraft, preparedAllowlist } from "./fixtures/messages"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const request = allowlistFrom(
  entries.conversations,
  new Set(pendingDraft.conversations)
)

const reviewList = () => ({
  rows: reviewRows(entries.conversations, request),
  list: preparedAllowlist(request),
})

const body =
  (state: MessagesReviewState, compact = false) =>
  () => (
    <MessagesReviewBody
      state={state}
      compact={compact}
      label="passkey"
      reachable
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
    render: body({
      status: "review",
      refused: false,
      ...reviewList(),
      strength: "passkey",
    }),
    role: "status",
    message: "3 conversations will be allowed · check the list, then sign.",
  },
  {
    state: "review on a phone",
    render: body(
      {
        status: "review",
        refused: false,
        ...reviewList(),
        strength: "passkey",
      },
      true
    ),
    role: "status",
    message: "3 conversations will be allowed · check the list, then sign.",
  },
  {
    state: "review of a list that only got shorter",
    render: body({
      status: "review",
      refused: false,
      ...reviewList(),
      strength: "tap",
    }),
    role: "status",
    message:
      "3 conversations will stay allowed. Nothing is added, so no passkey is needed.",
  },
  {
    state: "saved on a tap",
    render: body({ status: "signed", ...reviewList(), strength: "tap" }),
    role: "status",
    message: "Allowed conversations updated.",
  },
  {
    state: "waiting",
    render: body({ status: "waiting", ...reviewList(), strength: "passkey" }),
    role: "status",
    message: "Waiting for your passkey…",
  },
  {
    state: "refused",
    render: body({
      status: "review",
      refused: true,
      ...reviewList(),
      strength: "passkey",
    }),
    role: "alert",
    message:
      "The passkey was not accepted Nothing changed. Sign again to apply the list.",
  },
  {
    state: "signed",
    render: body({ status: "signed", ...reviewList(), strength: "passkey" }),
    role: "status",
    message: "Signed. Allowed conversations updated.",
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
