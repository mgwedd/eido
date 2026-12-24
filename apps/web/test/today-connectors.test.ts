import { describe, expect, test } from "vitest"

import {
  catalogConnectorRows,
  connectorRow,
  connectorSummary,
  formatSynced,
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
      dot: "healthy",
      status: "Healthy",
      detail: "Synced 32 min ago",
      link: null,
    })
  })
  test("healthy without a recorded sync does not invent one", () => {
    expect(connectorRow(drive, NOW).detail).toBe("Not synced yet")
  })
  test("open says why and what to check", () => {
    expect(connectorRow(protonMailOpen, NOW)).toEqual({
      name: "Proton Mail (Bridge)",
      dot: "open",
      status: "Paused",
      detail:
        "Proton Bridge is not answering. Open Proton Mail Bridge on the Mac. Eido connects again within about a minute.",
      link: null,
    })
  })
  test("degraded says why and when Eido tries again", () => {
    expect(connectorRow(driveDegraded, NOW)).toEqual({
      name: "Drive",
      dot: "degraded",
      status: "Paused",
      detail: `Google did not answer. Eido tries again at ${formatTime("2026-10-18T12:05:00.000Z")}.`,
      link: null,
    })
  })
  test("a refused sign-in links to the sign-in", () => {
    expect(
      connectorRow({ ...driveDisabled, lastError: "auth_failed" }, NOW)
    ).toEqual({
      name: "Drive",
      dot: "disabled",
      status: "Disabled",
      detail: "Google refused Eido's access. Sign in again.",
      link: { href: "/admin/connectors#connector-drive", label: "Reconnect" },
    })
  })
  test("disabled by drift links to the review", () => {
    expect(connectorRow(driveDrifted, NOW).link).toEqual({
      href: "/connectors#connector-drive",
      label: "Review",
    })
  })
})

describe("connectorRow while signed out on the Mac", () => {
  test("shows Unavailable with a grey dot and no failure count", () => {
    expect(
      connectorRow(
        { ...thingsUnavailable, health: "open", consecutiveFailures: 3 },
        NOW
      )
    ).toEqual({
      name: "Things",
      dot: "unavailable",
      status: "Unavailable",
      detail: "Your Mac is signed out. Sign in on the Mac.",
      link: null,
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
      rows.map((row) => [row.name, row.status, row.link?.href ?? null])
    ).toEqual([
      ["Gmail", "Not connected", "/admin/connectors#connector-gmail"],
      ["Drive", "Not connected", "/admin/connectors#connector-drive"],
      [
        "Proton Mail (Bridge)",
        "Not connected",
        "/admin/connectors#connector-proton-mail",
      ],
      [
        "Proton Calendar (invitations via Bridge)",
        "Not connected",
        "/admin/connectors#connector-proton-mail",
      ],
      ["SimpleFIN", "Not connected", "/admin/connectors#connector-simplefin"],
      ["Local folders", "Not connected", "/admin/connectors#connector-files"],
      ["Things", "Not connected", "/admin/connectors#connector-things"],
      [
        "Apple Calendar & Reminders",
        "Not connected",
        "/admin/connectors#connector-apple-eventkit",
      ],
      ["Messages", "Not connected", "/admin/connectors#connector-messages"],
    ])
    expect(rows[0]).toMatchObject({
      dot: "not-connected",
      detail: "",
      link: {
        href: "/admin/connectors#connector-gmail",
        label: "Connect",
      },
    })
  })
  test("a reported connector keeps the gate's row and offers no connect link", () => {
    const gmailRow = catalogConnectorRows([gmail], NOW)[0]
    expect(gmailRow).toEqual({
      id: "gmail",
      name: "Gmail",
      dot: "healthy",
      status: "Healthy",
      detail: "Synced 32 min ago",
      link: null,
    })
  })
  test("a connector whose credential was removed reads Not connected, with the way back", () => {
    const row = catalogConnectorRows(
      [{ ...gmail, credentialStored: false }],
      NOW
    )[0]
    expect(row?.status).toBe("Not connected")
    expect(row?.link?.label).toBe("Connect")
  })
})
