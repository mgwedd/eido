// @vitest-environment happy-dom
import { AssistantAccessScreen } from "../components/assistant-access-view"
import { EMPTY_DRAFT, draftFromView } from "@/lib/assistant-access"
import type { SettingsProposalState } from "@/lib/ask-settings"
import { accessView } from "./fixtures/assistant-access"
import { describeStates } from "./render-states"

const noop = () => {}

function screen(
  load: Parameters<typeof AssistantAccessScreen>[0]["load"],
  signing?: SettingsProposalState
) {
  return (
    <AssistantAccessScreen
      load={load}
      draft={load.status === "ready" ? draftFromView(load.view) : EMPTY_DRAFT}
      {...(signing === undefined ? {} : { signing })}
      onToggle={noop}
      onApproval={noop}
      onEmailRules={noop}
      onSave={noop}
      onRetry={noop}
    />
  )
}

describeStates("Claude access page", [
  {
    state: "loading",
    render: () => screen({ status: "loading" }),
    role: "status",
    message: "Loading Claude access…",
  },
  {
    state: "gate unreachable",
    render: () => screen({ status: "unreachable" }),
    role: "alert",
    message: "The gate did not answer. Check that Tailscale is connected.",
  },
  {
    state: "error",
    render: () => screen({ status: "error" }),
    role: "alert",
    message: "Claude access could not be read.",
  },
  {
    state: "unverified",
    render: () =>
      screen({ status: "ready", view: { ...accessView, verified: false } }),
    role: "alert",
    message:
      "The stored access could not be verified, so only status tools are on.",
  },
  {
    state: "signing",
    render: () =>
      screen({ status: "ready", view: accessView }, { status: "signing" }),
    role: "status",
    message: "Signing…",
  },
  {
    state: "saved",
    render: () =>
      screen({ status: "ready", view: accessView }, { status: "saved" }),
    role: "status",
    message: "Signed and saved.",
  },
  {
    state: "mismatch",
    render: () =>
      screen({ status: "ready", view: accessView }, { status: "mismatch" }),
    role: "alert",
    message: "The gate prepared a different change. Nothing was signed.",
  },
])
