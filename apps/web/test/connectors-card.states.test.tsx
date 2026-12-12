// @vitest-environment happy-dom
import { ConnectorsCard } from "../components/connectors-card"
import {
  appleUnavailable,
  gmail,
  sharedBridgeOpen,
  thingsUnavailable,
} from "./fixtures/connectors"
import { NOW } from "./fixtures/today"
import { describeStates } from "./render-states"

const card = (state: Parameters<typeof ConnectorsCard>[0]["state"]) => () => (
  <ConnectorsCard state={state} now={NOW} onRetry={() => undefined} />
)

describeStates("Today: connectors", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading connectors…",
  },
  {
    state: "empty (nothing pinned yet)",
    render: card({ status: "ready", connectors: [] }),
    role: "status",
    message: "0 manifests pinned · 0 breakers open",
  },
  {
    state: "populated",
    render: card({ status: "ready", connectors: [...sharedBridgeOpen] }),
    role: "status",
    message: "4 manifests pinned · 2 breakers open",
  },
  {
    state: "unavailable (signed out on the Mac)",
    render: card({
      status: "ready",
      connectors: [thingsUnavailable, gmail, appleUnavailable],
    }),
    role: "status",
    selector: "li:nth-child(7)",
    message: "ThingsUnavailableSigned out on the Mac",
  },

  {
    state: "error",
    render: card({ status: "error" }),
    role: "alert",
    message: "Couldn't load connectors.",
  },
])
