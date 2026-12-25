// @vitest-environment happy-dom
import { vi } from "vitest"
import { AdminProvider } from "../components/admin-step-up"
import { DevicesView } from "../components/devices-view"
import { fakeBrowser } from "./push-device"
import { describeStates } from "./render-states"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/",
}))

const card = () => (
  <AdminProvider>
    <DevicesView size="card" pushDevice={fakeBrowser({}).device} />
  </AdminProvider>
)

describeStates("Passkeys and devices", [
  {
    state: "loading",
    render: card,
    role: "status",
    message: "Loading your passkeys and devices…",
  },
  {
    state: "gate unreachable",
    render: card,
    fetch: { kind: "network-failure" },
    role: "alert",
    message: "No answer from your Mac. Check that Tailscale is connected.",
  },
  {
    state: "read failed",
    render: card,
    fetch: { kind: "response", status: 500 },
    role: "alert",
    message: "Your passkeys could not be read.",
  },
])
