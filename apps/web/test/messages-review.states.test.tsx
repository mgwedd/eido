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

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))

const reviewed = (asked = pendingDraft) => ({
  data,
  list: preparedAllowlist(asked),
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
    state: "signed",
    render: body({ status: "signed", ...reviewed() }),
    role: "status",
    message: "Signed. Your choice is in use.",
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
