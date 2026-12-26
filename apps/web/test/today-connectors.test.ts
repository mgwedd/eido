import { fact } from "@eido/schemas"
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
import { told } from "./fixtures/setup"
import { NOW } from "./fixtures/today"

const like = (words: RegExp): unknown => expect.stringMatching(words)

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
    expect(connectorRow(gmail, [], NOW)).toEqual({
      name: "Gmail",
      mark: "so",
      status: "Works",
      detail: "Synced 32 min ago",
      action: null,
    })
  })
  test("healthy without a recorded sync does not invent one", () => {
    expect(connectorRow(drive, [], NOW).detail).toBe("Not synced yet")
  })
  test("one that waits for the owner says why, and names what fixes it", () => {
    const [problem] = told(fact("proton-mail.connection", "not-answering"))
    expect(
      connectorRow(protonMailOpen, problem === undefined ? [] : [problem], NOW)
    ).toEqual({
      name: "Proton Mail",
      mark: "stopped",
      status: "Stopped",
      detail: `${problem?.says ?? ""} ${problem?.means ?? ""}`,
      action: {
        label: "Restart Bridge",
        href: "/?open=connections&connector=proton-mail",
      },
    })
  })
  test("one that passes by itself is paused, and says when eido tries next", () => {
    expect(
      connectorRow(
        driveDegraded,
        told(fact("google-drive.connection", "retrying")),
        NOW
      )
    ).toEqual({
      name: "Google Drive",
      mark: "past",
      status: "Paused",
      detail: `eido got no answer from Google Drive just now. It tries again by itself. Next try ${formatTime("2026-10-18T12:05:00.000Z")}.`,
      action: null,
    })
  })
  test("disabled by drift offers the review", () => {
    expect(
      connectorRow(
        driveDrifted,
        told(fact("google-drive.connection", "changed")),
        NOW
      ).action
    ).toEqual({
      label: "Review the change",
      href: "/?open=connections&connector=drive",
    })
  })
  test("one that works, with something left for the owner, waits", () => {
    expect(
      connectorRow(drive, told(fact("google-drive.sync", "no-owner")), NOW)
    ).toMatchObject({ mark: "waits", status: "Waits for you" })
  })
  test("without the Mac's words it still does not read as working", () => {
    expect(connectorRow(thingsUnavailable, [], NOW)).toEqual({
      name: "Things",
      mark: "stopped",
      status: "Stopped",
      detail: "",
      action: null,
    })
  })
})

describe("connectorSummary", () => {
  test("counts the connected ones that work", () => {
    expect(connectorSummary(sharedBridgeOpen)).toBe("2 of 4 working")
  })
  test("a disabled connector is not working, and a removed one is not counted", () => {
    expect(
      connectorSummary([
        gmail,
        driveDisabled,
        { ...drive, credentialStored: false },
      ])
    ).toBe("1 of 2 working")
  })
  test("says so when nothing is connected", () => {
    expect(connectorSummary([])).toBe("Nothing is connected yet.")
  })
})

describe("catalogConnectorRows", () => {
  test("a fresh install lists every built-in connector as Not connected, with setup where the web app has one", () => {
    const rows = catalogConnectorRows([], [], NOW)
    expect(
      rows.map((row) => [row.name, row.status, row.action?.label])
    ).toEqual([
      ["Gmail", "Not connected", "Connect"],
      ["Google Drive", "Not connected", "Connect"],
      ["Proton Mail", "Not connected", "Connect"],
      ["Proton Calendar", "Not connected", "Connect"],
      ["Bank", "Not connected", "Connect"],
      ["Folders", "Not connected", "Connect"],
      ["Things", "Not connected", "Connect"],
      ["Apple Calendar", "Not connected", "Connect"],
      ["Messages", "Not connected", "Connect"],
    ])
    expect(rows.at(-1)?.action?.href).toBe("/?open=messages")
    expect(rows[0]).toMatchObject({
      mark: "past",
      detail: "",
    })
  })
  test("a reported connector keeps the gate's row and offers no connect link", () => {
    const gmailRow = catalogConnectorRows([gmail], [], NOW)[0]
    expect(gmailRow).toEqual({
      id: "gmail",
      name: "Gmail",
      mark: "so",
      status: "Works",
      detail: "Synced 32 min ago",
      action: null,
    })
  })
  test("a connector whose credential was removed reads Not connected, with the way back", () => {
    const row = catalogConnectorRows(
      [{ ...gmail, credentialStored: false }],
      [],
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
          { ...drive, name: "simplefin" },
        ],
        told(
          fact("gmail.connection", "refused"),
          fact("google-drive.connection", "retrying"),
          fact("simplefin.sync", "no-owner"),
          fact("things.connection", "signed-out"),
          fact("apple.connection", "signed-out")
        )
      )
    ).toEqual([
      {
        names: "Gmail",
        why: like(/^Google .+ eido/),
        href: "/?open=connections&connector=gmail",
      },
      {
        names: "Things and Apple Calendar",
        why: "Your Mac is signed out. Sign in there, and eido goes on.",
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
  test("Messages alone leads to its own card, and to the review when its setup changed", () => {
    const messages = { ...gmail, name: "messages", enabled: false }
    const hrefs = (code: "refused" | "changed") =>
      stoppedConnections(
        [messages],
        told(fact("messages.connection", code))
      ).map(({ href }) => href)
    expect(hrefs("refused")).toEqual(["/?open=messages"])
    expect(hrefs("changed")).toEqual(["/?open=connections&connector=messages"])
  })
})
