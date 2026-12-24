// @vitest-environment happy-dom
import { AskScreen } from "../components/ask-view"
import type { SettingsProposalState } from "@/lib/ask-settings"
import { settingsAnswered } from "./fixtures/ask"
import { describeStates } from "./render-states"

const CARDS = '[aria-label="Settings proposals"]'

function render(settings: Record<number, SettingsProposalState> = {}) {
  return (
    <AskScreen
      state={{
        status: "ready",
        question: "Turn off the settings_read tool",
        result: settingsAnswered,
      }}
      proposals={{}}
      settings={settings}
      input=""
      busy={Object.values(settings).some((s) => s.status === "signing")}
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

describeStates("Ask settings proposal states", [
  {
    state: "settings answer",
    render: () => render(),
    role: "status",
    message: "read 0 of 0 matching messages in full",
  },
  {
    state: "signing",
    selector: `${CARDS} [role="status"]`,
    render: () => render({ 0: { status: "signing" } }),
    role: "status",
    message: "Signing…",
  },
  {
    state: "saved",
    selector: `${CARDS} [role="status"]`,
    render: () => render({ 0: { status: "saved" } }),
    role: "status",
    message: "Signed and saved.",
  },
  {
    state: "cancelled",
    selector: `${CARDS} [role="status"]`,
    render: () => render({ 0: { status: "cancelled" } }),
    role: "status",
    message: "The passkey prompt was cancelled. Nothing changed.",
  },
  {
    state: "mismatch",
    selector: `${CARDS} [role="alert"]`,
    render: () => render({ 0: { status: "mismatch" } }),
    role: "alert",
    message: "The gate prepared a different change. Nothing was signed.",
  },
  {
    state: "refused",
    selector: `${CARDS} [role="alert"]`,
    render: () =>
      render({
        0: {
          status: "refused",
          message: "the tool limits approval was refused",
        },
      }),
    role: "alert",
    message: "the tool limits approval was refused",
  },
  {
    state: "session ended",
    selector: `${CARDS} [role="alert"]`,
    render: () => render({ 0: { status: "expired" } }),
    role: "alert",
    message: "Your session ended. Sign in again, then retry.",
  },
  {
    state: "gate unreachable",
    selector: `${CARDS} [role="alert"]`,
    render: () => render({ 0: { status: "unreachable" } }),
    role: "alert",
    message: "The gate did not answer. Nothing changed.",
  },
])
