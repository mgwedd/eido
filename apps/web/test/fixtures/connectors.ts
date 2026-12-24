// Synthetic fixtures for the Connectors page. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type {
  CoreApiConnectorSyncStatus,
  CoreApiEntity,
  GateConnectorSettings,
} from "@eido/schemas"

type Connector = GateConnectorSettings["connectors"][number]
type SyncOutcome = CoreApiConnectorSyncStatus["connectors"][number]

const gmail: Connector = {
  name: "gmail",
  enabled: true,
  pinnedAt: "2026-10-01T09:00:00.000Z",
  scopes: ["https://scopes.example.invalid/mail.read"],
  health: "healthy",
  consecutiveFailures: 0,
  lastSuccessAt: "2026-10-18T11:28:00.000Z",
  manifestHash:
    "3c9a1f0b7d52e8a4c6b1093de5f7a2c84b61d09e3a7f5c2b8d4e6a10f9c7b3e1",
}

const drive: Connector = {
  name: "drive",
  enabled: true,
  pinnedAt: "2026-10-01T09:00:00.000Z",
  scopes: ["https://scopes.example.invalid/files.read"],
  health: "healthy",
  consecutiveFailures: 0,
  manifestHash:
    "a4125f6e0c9b83d1475ea2b6c0f8d93e15a7b4c26d08e9f13a5b7c4d2e6f9a05",
}

/** Proton Mail and Proton Calendar share Bridge health: both are open together. */
const bridgeOpen = (name: string): Connector => ({
  name,
  enabled: true,
  pinnedAt: "2026-10-03T09:00:00.000Z",
  scopes: [],
  health: "open",
  consecutiveFailures: 3,
  lastError: "handshake_failed",
  manifestHash:
    "5b22c8e1d4a7093f6b5e2c1a8d0f7e43b9a6c5d2e1f08a7b3c4d9e6f2a1b0c99",
  nextAttemptAt: "2026-10-18T10:14:00.000Z",
})

const protonMailOpen = bridgeOpen("proton-mail")
const protonCalendarOpen = bridgeOpen("proton-calendar")

/** What the gate reports when the Mac has no internet: nothing it reads there could be reached. */
const macOfflineConnectors: readonly Connector[] = ["gmail", "simplefin"].map(
  (name) => ({
    ...drive,
    name,
    health: "open",
    consecutiveFailures: 3,
    lastError: "unreachable",
    nextAttemptAt: "2026-10-18T12:01:00.000Z",
  })
)

const driveDegraded: Connector = {
  ...drive,
  health: "degraded",
  consecutiveFailures: 1,
  lastError: "timeout",
  nextAttemptAt: "2026-10-18T12:05:00.000Z",
}

/** Disabled by hand: the read response carries no drift detail. */
const driveDisabled: Connector = { ...drive, enabled: false }

/** Disabled by the gate because the tool manifest changed since it was pinned. */
const driveDrifted: Connector = {
  ...drive,
  enabled: false,
  drift: { added: ["drive.move_bulk"], removed: ["drive.save"] },
}

const sharedBridgeOpen: GateConnectorSettings["connectors"] = [
  gmail,
  protonMailOpen,
  protonCalendarOpen,
  drive,
]

/** A session-bound connector the gate reports unreachable while the owner is signed out on the Mac. */
const sessionBound = (name: string): Connector => ({
  name,
  enabled: true,
  pinnedAt: "2026-10-05T09:00:00.000Z",
  scopes: [],
  health: "healthy",
  consecutiveFailures: 0,
  unavailable: "session_unavailable",
  lastSuccessAt: "2026-10-18T08:02:00.000Z",
})

const thingsUnavailable = sessionBound("things")
const appleUnavailable = sessionBound("apple-eventkit")
const filesUnavailable = sessionBound("files")

const gmailSynced: SyncOutcome = {
  name: "gmail",
  outcome: "synced",
  at: "2026-10-18T11:20:00.000Z",
}

const gmailNoEntity: SyncOutcome = {
  name: "gmail",
  outcome: "failed",
  at: "2026-10-18T11:21:00.000Z",
  reason: "entity_required",
}

const driveNoEntity: SyncOutcome = { ...gmailNoEntity, name: "drive" }

const protonNoEntity: SyncOutcome = { ...gmailNoEntity, name: "proton-mail" }

const thingsRunFailed: SyncOutcome = {
  name: "things",
  outcome: "failed",
  at: "2026-10-18T11:22:00.000Z",
  reason: "run_failed",
}

const AS_OF = "2026-10-18T11:30:00.000Z"

export {
  AS_OF,
  appleUnavailable,
  drive,
  driveDegraded,
  driveDisabled,
  driveDrifted,
  filesUnavailable,
  driveNoEntity,
  gmail,
  gmailNoEntity,
  gmailSynced,
  protonCalendarOpen,
  macOfflineConnectors,
  protonMailOpen,
  protonNoEntity,
  sharedBridgeOpen,
  thingsRunFailed,
  thingsUnavailable,
}

export const personalEntity: CoreApiEntity = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "personal",
  name: "Personal",
  tag: "Personal",
  createdAt: "2026-10-01T09:00:00.000Z",
}

export const rentalEntity: CoreApiEntity = {
  id: "22222222-2222-4222-8222-222222222222",
  kind: "property",
  name: "Rental",
  tag: "Rental",
  createdAt: "2026-10-02T09:00:00.000Z",
}
