import { describe, expect, test } from "vitest"

import {
  catalogConnectorRows,
  connectorRow,
  connectorSummary,
  formatSynced,
  stoppedConnections,
} from "../lib/today-connectors"
import {
  drive,
  driveDegraded,
  driveDisabled,
  driveDrifted,
  gmail,
  protonMailOpen,
  sharedBridgeOpen,
  thingsUnavailable,
} from "./fixtures/connectors"
import type { Connector } from "../lib/connectors"
import { formatTime } from "../lib/simplefin-sync"
import { NOW } from "./fixtures/today"

describe("formatSynced", () => {
  test("names whole minutes", () => {
    expect(formatSynced("2026-10-18T11:56:00.000Z", NOW)).toBe(
      "Synced 4 min ago"
    )
  })
  test("switches to hours and days", () => {
    expect(formatSynced("2026-10-18T09:30:00.000Z", NOW)).toBe("Synced 2 h ago")
    expect(formatSynced("2026-10-15T12:00:00.000Z", NOW)).toBe("Synced 3 d ago")
  })
  test("under a minute reads as just now, and a future time never goes negative", () => {
    expect(formatSynced("2026-10-18T11:59:30.000Z", NOW)).toBe(
      "Synced just now"
    )
    expect(formatSynced("2026-10-18T12:05:00.000Z", NOW)).toBe(
      "Synced just now"
    )
  })
})

describe("connectorRow", () => {
  test("healthy shows the last sync", () => {
    expect(connectorRow(gmail, NOW)).toEqual({
      name: "Gmail",
      mark: "so",
      status: "Healthy",
      detail: "Synced 32 min ago",
      action: null,
    })
  })
  test("healthy without a recorded sync does not invent one", () => {
    expect(connectorRow(drive, NOW).detail).toBe("Not synced yet")
  })
  test("open says why and what to check", () => {
    expect(connectorRow(protonMailOpen, NOW)).toEqual({
      name: "Proton Mail (Bridge)",
      mark: "stopped",
      status: "Paused",
      detail:
        "Proton Bridge is not answering. Open Proton Mail Bridge on the Mac. Eido connects again within about a minute.",
      action: null,
    })
  })
  test("degraded says why and when Eido tries again", () => {
    expect(connectorRow(driveDegraded, NOW)).toEqual({
      name: "Drive",
      mark: "stopped",
      status: "Paused",
      detail: `Google did not answer. Eido tries again at ${formatTime("2026-10-18T12:05:00.000Z")}.`,
      action: null,
    })
  })
  test("a refused sign-in offers the sign-in", () => {
    expect(
      connectorRow({ ...driveDisabled, lastError: "auth_failed" }, NOW)
    ).toEqual({
      name: "Drive",
      mark: "stopped",
      status: "Disabled",
      detail: "Google refused Eido's access. Sign in again.",
      action: {
        label: "Reconnect",
        href: "/?open=connections&connector=drive",
      },
    })
  })
  test("disabled by drift offers the review", () => {
    expect(connectorRow(driveDrifted, NOW).action).toEqual({
      label: "Review",
      href: "/?open=connections&connector=drive",
    })
  })
  test("one that eido turned off, with nothing for the owner to do, is off and not stopped", () => {
    expect(connectorRow(driveDisabled, NOW)).toMatchObject({
      mark: "past",
      status: "Disabled",
      action: null,
    })
  })
})

describe("connectorRow while signed out on the Mac", () => {
  test("shows Unavailable and no failure count", () => {
    expect(
      connectorRow(
        { ...thingsUnavailable, health: "open", consecutiveFailures: 3 },
        NOW
      )
    ).toEqual({
      name: "Things",
      mark: "stopped",
      status: "Unavailable",
      detail: "Your Mac is signed out. Sign in on the Mac.",
      action: null,
    })
  })
  test("a disabled session-bound connector reads Disabled", () => {
    expect(
      connectorRow({ ...thingsUnavailable, enabled: false }, NOW).status
    ).toBe("Disabled")
  })
})

describe("connectorSummary", () => {
  test("counts the connected ones that work", () => {
    expect(connectorSummary(sharedBridgeOpen, NOW)).toBe("2 of 4 working")
  })
  test("a disabled connector is not working, and a removed one is not counted", () => {
    expect(
      connectorSummary(
        [gmail, driveDisabled, { ...drive, credentialStored: false }],
        NOW
      )
    ).toBe("1 of 2 working")
  })
  test("says so when nothing is connected", () => {
    expect(connectorSummary([], NOW)).toBe("Nothing is connected yet.")
  })
})

describe("catalogConnectorRows", () => {
  test("a fresh install lists every built-in connector as Not connected, with setup where the web app has one", () => {
    const rows = catalogConnectorRows([], NOW)
    expect(
      rows.map((row) => [row.name, row.status, row.action?.label])
    ).toEqual([
      ["Gmail", "Not connected", "Connect"],
      ["Drive", "Not connected", "Connect"],
      ["Proton Mail (Bridge)", "Not connected", "Connect"],
      ["Proton Calendar (invitations via Bridge)", "Not connected", "Connect"],
      ["SimpleFIN", "Not connected", "Connect"],
      ["Local folders", "Not connected", "Connect"],
      ["Things", "Not connected", "Connect"],
      ["Apple Calendar & Reminders", "Not connected", "Connect"],
      ["Messages", "Not connected", "Connect"],
    ])
    expect(rows.at(-1)?.action?.href).toBe("/?open=messages")
    expect(rows[0]).toMatchObject({
      mark: "past",
      detail: "",
    })
  })
  test("a reported connector keeps the gate's row and offers no connect link", () => {
    const gmailRow = catalogConnectorRows([gmail], NOW)[0]
    expect(gmailRow).toEqual({
      id: "gmail",
      name: "Gmail",
      mark: "so",
      status: "Healthy",
      detail: "Synced 32 min ago",
      action: null,
    })
  })
  test("a connector whose credential was removed reads Not connected, with the way back", () => {
    const row = catalogConnectorRows(
      [{ ...gmail, credentialStored: false }],
      NOW
    )[0]
    expect(row?.status).toBe("Not connected")
    expect(row?.action?.label).toBe("Connect")
  })
})

describe("stoppedConnections", () => {
  test("those that need the owner, by what stopped them", () => {
    const refused = { ...gmail, enabled: false, lastError: "auth_failed" }
    expect(
      stoppedConnections(
        [
          refused,
          drive,
          driveDegraded,
          thingsUnavailable,
          { ...thingsUnavailable, name: "apple-eventkit" },
        ],
        NOW
      )
    ).toEqual([
      {
        names: "Gmail",
        why: "Google refused Eido's access.",
        href: "/?open=connections&connector=gmail",
      },
      {
        names: "Things and Apple Calendar & Reminders",
        why: "Your Mac is signed out.",
        href: "/?open=connections",
      },
    ])
  })
  test("Messages alone leads to its own card, and to the review when its setup changed", () => {
    const refused = { ...gmail, name: "messages", enabled: false }
    const hrefs = (connector: Connector) =>
      stoppedConnections([connector], NOW).map(({ href }) => href)
    expect(hrefs({ ...refused, lastError: "auth_failed" })).toEqual([
      "/?open=messages",
    ])
    expect(hrefs({ ...refused, drift: driveDrifted.drift })).toEqual([
      "/?open=connections&connector=messages",
    ])
  })
})
