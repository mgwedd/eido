// Synthetic fixtures for Connections. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { GatePassView, GateProtonDriveView } from "@eido/schemas"
import type { ConnectionsData } from "@/lib/connections"
import type { Connector } from "@/lib/connectors"
import { passCommands } from "../pass-commands"

/** A day well before the synthetic access token ends. */
export const TODAY = new Date("2026-10-18T12:00:00.000Z")
export const READ_AT = "2026-10-18T11:30:00.000Z"

const base = {
  enabled: true,
  pinnedAt: "2026-10-01T09:00:00.000Z",
  scopes: [],
  health: "healthy",
  consecutiveFailures: 0,
  lastSuccessAt: "2026-10-18T11:28:00.000Z",
} as const satisfies Partial<Connector>

/** A connector that works, with anything that differs. */
export const connector = (
  name: string,
  more: Partial<Connector> = {}
): Connector => ({ ...base, name, ...more })

export const signedOut = (name: string): Connector =>
  connector(name, { enabled: false, lastError: "auth_failed" })

export const passUnset: GatePassView = {
  commands: passCommands("not_set_up", { proton_pass: "ready" }),
  tokenSet: false,
  verified: true,
  settings: { token: "keep", keys: [] },
}

export const passSet: GatePassView = {
  ...passUnset,
  tokenSet: true,
  settings: {
    token: "keep",
    tokenExpiresOn: "2027-06-01",
    keys: [
      {
        vendor: "openai",
        shareId: "share-1",
        itemId: "item-1",
        field: "password",
        title: "Work key",
      },
    ],
  },
}

export const driveEmpty: GateProtonDriveView = {
  verified: true,
  settings: { folders: [] },
  locked: [],
}

export const driveSet: GateProtonDriveView = {
  ...driveEmpty,
  settings: {
    folders: [
      { id: "boat", name: "Boat papers", token: "BOATTOKEN1" },
      { id: "trips", name: "Trips", token: "TRIPTOKEN1" },
    ],
  },
}

/** What the connections are read from, with nothing connected unless given. */
export function data({
  connectors = [],
  gate = {},
  ...rest
}: Partial<Omit<ConnectionsData, "gate">> & {
  connectors?: Connector[]
  gate?: Partial<Omit<ConnectionsData["gate"], "status" | "connectors">>
} = {}): ConnectionsData {
  return {
    gate: {
      status: "ready",
      connectors,
      problems: [],
      asOf: READ_AT,
      ...gate,
    },
    sync: [],
    roots: [],
    pass: { status: "ready", view: passUnset },
    drive: { status: "ready", view: driveEmpty },
    ...rest,
  }
}
