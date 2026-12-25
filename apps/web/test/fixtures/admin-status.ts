// Synthetic fixtures for the parts in the health card. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { GateAdminStack, StackJobStatus } from "@eido/schemas"

type Processes = StackJobStatus["processes"]

const gateAndWeb: Processes = [
  { name: "gate", state: "running", controllable: false },
  { name: "web", state: "running", controllable: false },
]

const running: Processes = [
  ...gateAndWeb,
  { name: "core", state: "running", controllable: true },
  { name: "llama", state: "running", controllable: true },
]

const stopped: Processes = [
  ...gateAndWeb,
  { name: "core", state: "stopped", controllable: true },
  { name: "llama", state: "stopped", controllable: true },
]

const starting: Processes = [
  ...gateAndWeb,
  { name: "core", state: "starting", controllable: true },
  { name: "llama", state: "starting", controllable: true },
]

const stopping: Processes = [
  ...gateAndWeb,
  { name: "core", state: "stopping", controllable: true },
  { name: "llama", state: "stopping", controllable: true },
]

const llamaOnly: Processes = [
  ...gateAndWeb,
  { name: "core", state: "running", controllable: true },
  {
    name: "llama",
    state: "unavailable",
    controllable: true,
    message: "llama-server exited with code 1",
  },
]

const job = (processes: Processes): StackJobStatus => ({
  processes,
  tasks: [],
})

const stackAvailable = (processes: Processes): GateAdminStack => ({
  supervisor: "available",
  jobs: job(processes),
})

const stackUnavailable: GateAdminStack = { supervisor: "unavailable" }

export {
  job,
  llamaOnly,
  running,
  stackAvailable,
  stackUnavailable,
  starting,
  stopped,
  stopping,
}
