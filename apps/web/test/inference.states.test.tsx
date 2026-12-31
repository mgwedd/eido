// @vitest-environment happy-dom
import { vi } from "vitest"
import { AdminProvider } from "../components/admin-step-up"
import { OutsideModels } from "../components/inference-models"
import { accessView } from "./fixtures/access"
import { capabilities, mailSummaries } from "./fixtures/inference"
import { describeStates } from "./render-states"
import { serveAnswers } from "./thing-gate"
import { waitUntil } from "./wait-until"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/",
}))

/** The list with a gate that answers so; the stub goes in after the row's own. */
function served(held: unknown) {
  serveAnswers({
    "/api/gate/inference/capabilities": held,
    "/api/gate/access": accessView(),
    "/api/core/ask/readers": { apple: false },
    "/api/gate/auth/step-up": { expiresAt: null },
  })
  return view
}
const view = (
  <AdminProvider>
    <OutsideModels />
  </AdminProvider>
)
const listed = (container: HTMLElement) =>
  waitUntil(
    () => container.querySelector("[data-model=apple]") !== null,
    "the list never showed"
  )

describeStates("The other models", [
  {
    state: "loading: the providers and the rules are being read",
    render: () => view,
    role: "status",
    message: "Loading the other models…",
  },
  {
    state: "gate unreachable",
    render: () => view,
    fetch: { kind: "network-failure" },
    role: "alert",
    message: "No answer from your Mac. Check that Tailscale is connected.",
  },
  {
    state: "error: the gate answered with something unusable",
    render: () => served({ providers: "none" }),
    settle: (container) =>
      waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "it never said it failed"
      ),
    role: "alert",
    message: "The other models could not be read.",
  },
  {
    state: "a route from before the rules has stopped",
    render: () => served({ ...capabilities, ended: [mailSummaries] }),
    settle: listed,
    role: "status",
    message:
      "One of your old routes stopped“Mail summaries” sent Proton mail to Proton Lumo to be summed up.Your access rules decide now what goes out, and to whom.Make a ruleGot it",
  },
])
