// @vitest-environment happy-dom
import { ConnectorsSection } from "../components/connectors-card"
import {
  appleUnavailable,
  gmail,
  macOfflineConnectors,
  sharedBridgeOpen,
  thingsUnavailable,
} from "./fixtures/connectors"
import { NOW } from "./fixtures/today"
import { describeStates } from "./render-states"

const card =
  (state: Parameters<typeof ConnectorsSection>[0]["state"]) => () => (
    <ConnectorsSection state={state} now={NOW} onRetry={() => undefined} />
  )

describeStates("My day: connections", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading connections…",
  },
  {
    state: "empty (nothing pinned yet)",
    render: card({ status: "ready", connectors: [] }),
    role: "status",
    message: "Nothing is connected yet.",
  },
  {
    state: "populated",
    render: card({ status: "ready", connectors: [...sharedBridgeOpen] }),
    role: "status",
    message: "2 of 4 working",
  },
  {
    state: "unavailable (signed out on the Mac)",
    render: card({
      status: "ready",
      connectors: [thingsUnavailable, gmail, appleUnavailable],
    }),
    role: "status",
    selector: "li:nth-child(7)",
    message: "ThingsUnavailable. Your Mac is signed out. Sign in on the Mac.",
  },
  {
    state: "the Mac is offline (said once, above the rows)",
    render: card({ status: "ready", connectors: [...macOfflineConnectors] }),
    role: "status",
    selector: '[data-slot="offline-notice"]',
    message: "Your Mac is offline. eido catches up by itself when it is back.",
  },
  {
    state: "a row the offline line explains",
    render: card({ status: "ready", connectors: [...macOfflineConnectors] }),
    role: "status",
    selector: "li:nth-child(1)",
    message: "GmailPaused",
  },
  {
    state: "gate unreachable",
    render: card({ status: "offline" }),
    role: "alert",
    message: "Couldn't load your connections.",
  },
  {
    state: "error",
    render: card({ status: "error" }),
    role: "alert",
    message: "Couldn't load your connections.",
  },
])
