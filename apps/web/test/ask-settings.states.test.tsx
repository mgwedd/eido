// @vitest-environment happy-dom
import { vi } from "vitest"
import type { SettingsProposalState } from "@/lib/ask-settings"
import { AskScreenAt } from "./ask-screen"
import { settingsAnswered, toolLimits, toolsInForce } from "./fixtures/ask"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const CARDS = '[aria-label="Settings proposals"]'

/** The gate answers what is in force, never when that is null; every other request stays pending. */
function gateHas(inForce: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      url === "/api/gate/permissions/tools" && inForce !== null
        ? Promise.resolve(Response.json(inForce))
        : new Promise<Response>(() => {})
    )
  )
}

const offered = (container: HTMLElement) =>
  waitUntil(
    () => container.querySelector(`${CARDS} button`) !== null,
    "the card never offered the change"
  )

function render(
  settings: Record<number, SettingsProposalState> = {},
  inForce: unknown = toolsInForce
) {
  gateHas(inForce)
  return (
    <AskScreenAt
      turns={[
        {
          status: "ready",
          question: "Turn off the settings_read tool",
          result: settingsAnswered,
        },
      ]}
      actions={{
        settings,
        busy: Object.values(settings).some((s) => s.status === "signing"),
      }}
    />
  )
}

describeStates("Ask settings proposal states", [
  {
    state: "made from limits that are no longer in force",
    selector: `${CARDS} [role="alert"]`,
    render: () => render({}, toolLimits),
    settle: (container) =>
      waitUntil(
        () => container.querySelector(`${CARDS} [role="alert"]`) !== null,
        "the card never said so"
      ),
    role: "alert",
    message: "This setting changed since. Ask again.",
  },
  {
    state: "limits in force that cannot be read",
    selector: `${CARDS} [role="alert"]`,
    render: () => render({}, { odd: true }),
    settle: offered,
    role: "alert",
    message: "This setting could not be read.",
  },
  {
    state: "reading",
    selector: `${CARDS} [role="status"]`,
    render: () => render({}, null),
    role: "status",
    message: "Reading the setting…",
  },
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
    settle: offered,
    selector: `${CARDS} [role="status"]`,
    render: () => render({ 0: { status: "cancelled" } }),
    role: "status",
    message: "The passkey prompt was cancelled. Nothing changed.",
  },
  {
    state: "mismatch",
    settle: offered,
    selector: `${CARDS} [role="alert"]`,
    render: () => render({ 0: { status: "mismatch" } }),
    role: "alert",
    message: "eido prepared another change, so nothing was signed.",
  },
  {
    state: "refused",
    settle: offered,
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
    settle: offered,
    selector: `${CARDS} [role="alert"]`,
    render: () => render({ 0: { status: "expired" } }),
    role: "alert",
    message: "Your session ended. Sign in again, then retry.",
  },
  {
    state: "gate unreachable",
    settle: offered,
    selector: `${CARDS} [role="alert"]`,
    render: () => render({ 0: { status: "unreachable" } }),
    role: "alert",
    message: "No answer from your Mac. Nothing changed.",
  },
])
