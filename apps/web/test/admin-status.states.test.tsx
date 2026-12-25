// @vitest-environment happy-dom
import type { StackJobStatus } from "@eido/schemas"
import { StatusBody } from "../components/admin-status-view"
import {
  doctorAllOk,
  doctorMixed,
  llamaOnly,
  running,
  starting,
  stopped,
  stopping,
} from "./fixtures/admin-status"
import {
  backupFresh,
  chainBroken,
  chainOk,
  chainOneRow,
} from "./fixtures/settings"
import { describeStates } from "./render-states"

type Props = Parameters<typeof StatusBody>[0]
const record: Props["record"] = {
  backup: { status: "ready", value: backupFresh },
  chain: { status: "ready", value: chainOk },
}
const RECORD = '[data-slot="record"]'
const body = (props: Pick<Props, "state"> & Partial<Props>) => () => (
  <StatusBody
    acting={null}
    notice={null}
    loginPending={false}
    record={record}
    onCheck={() => undefined}
    onAct={() => undefined}
    onToggleLogin={() => undefined}
    onRetry={() => undefined}
    {...props}
  />
)

const ready = (processes: StackJobStatus["processes"]) =>
  ({
    status: "ready",
    processes,
    checks: { kind: "ready", checks: doctorMixed.checks },
    loginItem: { kind: "ready", enabled: true },
  }) satisfies Props["state"]

describeStates("Admin status", [
  {
    state: "loading",
    render: body({ state: { status: "loading" } }),
    role: "status",
    message: "Checking how eido is…",
  },
  {
    state: "error",
    render: body({ state: { status: "error" } }),
    role: "alert",
    message: "eido's state could not be read.",
  },
  {
    state: "gate unreachable",
    render: body({ state: { status: "unreachable" } }),
    role: "alert",
    message: "No answer from your Mac. Check that Tailscale is connected.",
  },
  {
    state: "supervisor down",
    render: body({ state: { status: "down" } }),
    role: "alert",
    message:
      "eido cannot start, stop or change its parts right now. On the Mac, run pnpm stack:status.",
  },
  {
    state: "running",
    render: body({ state: ready(running) }),
    role: "status",
    message: "Core Running, Gate Running, AI model Running, App Running",
  },
  {
    state: "running with checks all OK",
    render: body({
      state: {
        ...ready(running),
        checks: { kind: "ready", checks: doctorAllOk.checks },
      },
    }),
    role: "status",
    message: "Core Running, Gate Running, AI model Running, App Running",
  },
  {
    state: "one process unavailable",
    render: body({ state: ready(llamaOnly) }),
    role: "status",
    message: "Core Running, Gate Running, AI model Unavailable, App Running",
  },
  {
    state: "stopped",
    render: body({ state: ready(stopped) }),
    role: "status",
    message: "eido cannot answer or sync until these are on.",
  },
  {
    state: "acting (restart)",
    render: body({
      state: ready(running),
      acting: { verb: "restart", names: ["core", "llama"] },
    }),
    role: "status",
    message: "Restarting Core and AI model…",
  },
  {
    state: "acting (stop)",
    render: body({
      state: ready(running),
      acting: { verb: "stop", names: ["core", "llama"] },
    }),
    role: "status",
    message: "Stopping Core and AI model…",
  },
  {
    state: "acting (start)",
    render: body({
      state: ready(stopped),
      acting: { verb: "start", names: ["core", "llama"] },
    }),
    role: "status",
    message: "Starting Core and AI model…",
  },
  {
    state: "supervisor reports processes starting",
    render: body({ state: ready(starting) }),
    role: "status",
    message: "Starting Core and AI model…",
  },
  {
    state: "supervisor reports processes stopping",
    render: body({ state: ready(stopping) }),
    role: "status",
    message: "Stopping Core and AI model…",
  },
  {
    state: "a Start, Stop or Restart refused",
    render: body({
      state: ready(running),
      notice: "Something else is starting or stopping.",
    }),
    role: "alert",
    message: "Something else is starting or stopping.",
  },
  {
    state: "the record is complete",
    render: body({ state: ready(running) }),
    role: "status",
    selector: RECORD,
    message: "Complete, 42 steps",
  },
  {
    state: "the record holds one step",
    render: body({
      state: ready(running),
      record: { ...record, chain: { status: "ready", value: chainOneRow } },
    }),
    role: "status",
    selector: RECORD,
    message: "Complete, 1 step",
  },
  {
    state: "the record is being checked",
    render: body({ state: ready(running), checking: true }),
    role: "status",
    selector: RECORD,
    message: "Checking…",
  },
  {
    state: "the record is broken",
    render: body({
      state: ready(running),
      record: { ...record, chain: { status: "ready", value: chainBroken } },
    }),
    role: "alert",
    message: "A row does not link to the one before it.",
  },
  {
    state: "the record cannot be read: offline",
    render: body({
      state: ready(running),
      record: { ...record, chain: { status: "offline" } },
    }),
    role: "status",
    selector: RECORD,
    message: "No answer from your Mac",
  },
  {
    state: "the record cannot be read: error",
    render: body({
      state: ready(running),
      record: { ...record, chain: { status: "error" } },
    }),
    role: "status",
    selector: RECORD,
    message: "Could not be checked",
  },
])
