// @vitest-environment happy-dom
import {
  ALL_FILTERS,
  DevBody,
  type PanelState,
} from "../components/admin-dev-view"
import type { PanelData } from "../lib/dev-panel/panel"
import {
  emptyLogs,
  noServer,
  populated,
  unreachable,
} from "./fixtures/dev-panel"
import { describeStates } from "./render-states"

const body =
  (state: PanelState, filters = ALL_FILTERS) =>
  () => (
    <DevBody
      state={state}
      filters={filters}
      paused={false}
      notice=""
      onFilters={() => {}}
      onTogglePause={() => {}}
      onRefresh={() => {}}
      onCopy={() => {}}
    />
  )

const ready = (data: PanelData): PanelState => ({ status: "ready", data })
const SUMMARY = '[data-region="summary"]'
const LOG = '[data-region="log"]'

describeStates("dev panel", [
  {
    state: "loading",
    render: body({ status: "loading" }),
    role: "status",
    selector: '[role="status"]:not([data-region])',
    message: "Loading diagnostics…",
  },
  {
    state: "populated",
    render: body(ready(populated)),
    role: "status",
    selector: SUMMARY,
    message: "Web, gate and core are answering.",
  },
  {
    state: "service unreachable",
    render: body(ready(unreachable)),
    role: "alert",
    selector: `[role="alert"]${SUMMARY}`,
    message: "Not answering: gate, core.",
  },
  {
    state: "empty",
    render: body(ready(emptyLogs)),
    role: "status",
    selector: `[role="status"]${LOG}`,
    message: "No lines in the gate, core, web or supervisor logs.",
  },
  {
    state: "error",
    render: body(ready(noServer)),
    role: "alert",
    selector: `[role="alert"]${LOG}`,
    message: "Could not read the logs from the web server.",
  },
  {
    state: "filtered to nothing",
    render: body(ready(populated), {
      services: ["core"],
      levels: ["error", "warn", "info"],
    }),
    role: "status",
    selector: `[role="status"]${LOG}`,
    message: "No lines match the filters.",
  },
])
