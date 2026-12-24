// @vitest-environment happy-dom
import { SettingsView } from "../components/settings-view"
import { fakeBrowser } from "./push-device"
import { describeStates } from "./render-states"

const full = () => (
  <SettingsView pushDevice={fakeBrowser({ supported: false }).device} />
)

describeStates("Look, alerts and shortcuts", [
  {
    state: "loading what eido may do",
    render: full,
    role: "status",
    selector: '[role="status"].sr-only',
    message: "Loading what eido may do…",
  },
  {
    state: "gate unreachable",
    render: full,
    fetch: { kind: "network-failure" },
    role: "alert",
    message: "Can't reach the gate on the host.",
  },
  {
    state: "read failed",
    render: full,
    fetch: { kind: "response", status: 500 },
    role: "alert",
    message: "Could not read what eido may do from the gate.",
  },
])
