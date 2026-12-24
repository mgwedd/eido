// @vitest-environment happy-dom
import { ConnectorsBody } from "../components/connectors-view"
import {
  AS_OF,
  appleUnavailable,
  filesUnavailable,
  driveDegraded,
  driveDisabled,
  driveDrifted,
  drive,
  gmail,
  gmailNoEntity,
  macOfflineConnectors,
  sharedBridgeOpen,
  thingsRunFailed,
  thingsUnavailable,
} from "./fixtures/connectors"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

type State = Parameters<typeof ConnectorsBody>[0]["state"]
const body = (state: State) => () => (
  <ConnectorsBody state={state} onRetry={() => undefined} />
)

describeStates("Connectors", [
  {
    state: "loading",
    render: body({ status: "loading" }),
    role: "status",
    message: "Loading connectors…",
  },
  {
    state: "empty (nothing pinned yet)",
    render: body({ status: "ready", connectors: [], asOf: AS_OF }),
    role: "status",
    message: "0 of 9 connected",
  },
  {
    state: "healthy",
    render: body({ status: "ready", connectors: [gmail], asOf: AS_OF }),
    role: "status",
    message: "1 of 9 connected",
  },
  {
    state: "degraded",
    render: body({
      status: "ready",
      connectors: [gmail, driveDegraded],
      asOf: AS_OF,
    }),
    role: "status",
    message: "2 of 9 connected",
  },
  {
    state: "open (shared Bridge health)",
    render: body({
      status: "ready",
      connectors: sharedBridgeOpen,
      asOf: AS_OF,
    }),
    role: "status",
    message: "4 of 9 connected",
  },
  {
    state: "the Mac is offline",
    render: body({
      status: "ready",
      connectors: [...macOfflineConnectors],
      asOf: AS_OF,
    }),
    role: "status",
    selector: '[data-slot="offline-notice"]',
    message: "Your Mac is offline. Eido catches up by itself when it is back.",
  },
  {
    state: "disabled",
    render: body({ status: "ready", connectors: [driveDisabled], asOf: AS_OF }),
    role: "status",
    message: "1 of 9 connected",
  },
  {
    state: "disabled by manifest drift",
    render: body({ status: "ready", connectors: [driveDrifted], asOf: AS_OF }),
    role: "status",
    message: "1 of 9 connected",
  },
  {
    state: "unavailable (signed out on the Mac)",
    render: body({
      status: "ready",
      connectors: [
        gmail,
        thingsUnavailable,
        appleUnavailable,
        filesUnavailable,
      ],
      asOf: AS_OF,
    }),
    role: "status",
    selector: '[data-slot="session-notice"]',
    message:
      "Things, Apple Calendar & Reminders and Local folders come back when you sign in on the Mac.",
  },

  {
    state: "core sync failed: no entity for the account",
    render: body({
      status: "ready",
      connectors: [gmail],
      asOf: AS_OF,
      syncStatus: [gmailNoEntity],
    }),
    role: "status",
    selector: '[data-slot="sync-status"]',
    message: "No entity for this account",
  },
  {
    state: "no entity: the owner question is loading the entities",
    render: body({
      status: "ready",
      connectors: [gmail],
      asOf: AS_OF,
      syncStatus: [gmailNoEntity],
    }),
    role: "status",
    selector: '[data-slot="entity-question-status"]',
    message: "Loading entities…",
  },
  {
    state: "no entity: the entities cannot be read",
    render: body({
      status: "ready",
      connectors: [gmail],
      asOf: AS_OF,
      syncStatus: [gmailNoEntity],
    }),
    fetch: { kind: "network-failure" },
    settle: (container) =>
      waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the owner question never reported the entities as unreadable"
      ),
    role: "alert",
    selector: '[data-slot="entity-question-status"]',
    message: "The entities could not be loaded.",
  },
  {
    state: "core sync failed: any other reason",
    render: body({
      status: "ready",
      connectors: [gmail, drive],
      asOf: AS_OF,
      syncStatus: [thingsRunFailed, { ...thingsRunFailed, name: "drive" }],
    }),
    role: "status",
    selector: '[data-slot="sync-status"]',
    message: "Last sync failed",
  },

  {
    state: "offline",
    render: body({ status: "offline" }),
    role: "status",
    message: "Offline. Connector status is not stored on this device.",
  },
  {
    state: "error",
    render: body({ status: "error" }),
    role: "alert",
    message: "Could not read connector status from the gate.",
  },
])
