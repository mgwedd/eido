import { describe, expect, test, vi } from "vitest"
import {
  bridgeNotice,
  breakerLabel,
  disabledByDrift,
  displayName,
  loadConnectors,
  loadSyncStatus,
  syncFailureMessage,
  catalogRows,
  connectorAnchor,
  healthLabel,
  invitationsWait,
  sessionNotice,
} from "../lib/connectors"
import {
  AS_OF,
  appleUnavailable,
  driveDegraded,
  filesUnavailable,
  thingsUnavailable,
  driveDisabled,
  driveDrifted,
  gmail,
  protonCalendarOpen,
  protonMailOpen,
} from "./fixtures/connectors"

describe("labels", () => {
  test("names known connectors and passes others through", () => {
    expect(displayName("gmail")).toBe("Gmail")
    expect(displayName("messages")).toBe("Messages")
    expect(displayName("local-folders")).toBe("local-folders")
  })
  test("a disabled connector reads Disabled whatever its health", () => {
    expect(healthLabel(driveDisabled)).toBe("Disabled")
    expect(healthLabel({ ...gmail, health: "degraded" })).toBe("Paused")
    expect(healthLabel(protonMailOpen)).toBe("Paused")
  })
  test("breaker follows health", () => {
    expect(breakerLabel("healthy")).toBe("Closed")
    expect(breakerLabel("degraded")).toBe("Backing off")
    expect(breakerLabel("open")).toBe("Open")
  })
})

describe("shared Bridge health", () => {
  test("no notice while Bridge connectors are healthy", () => {
    expect(
      bridgeNotice([{ ...protonMailOpen, health: "healthy" }, gmail])
    ).toBeNull()
  })
  test("no notice for a non-Bridge connector being open", () => {
    expect(bridgeNotice([{ ...gmail, health: "open" }])).toBeNull()
  })
  test("names the calendar only when the gate reports a calendar row", () => {
    expect(bridgeNotice([protonMailOpen])?.detail).toBe("Proton Mail waits.")
    expect(bridgeNotice([protonMailOpen, protonCalendarOpen])?.detail).toBe(
      "Proton Mail and Proton Calendar invitations wait."
    )
  })
  test("invitations wait only on an unhealthy calendar row", () => {
    expect(invitationsWait(protonCalendarOpen)).toBe(true)
    expect(invitationsWait({ ...protonCalendarOpen, health: "healthy" })).toBe(
      false
    )
    expect(invitationsWait(protonMailOpen)).toBe(false)
  })
})

describe("signed out on the Mac", () => {
  test("a session-bound connector reads Unavailable, even with an open breaker", () => {
    expect(healthLabel(thingsUnavailable)).toBe("Unavailable")
    expect(healthLabel({ ...thingsUnavailable, health: "open" })).toBe(
      "Unavailable"
    )
  })
  test("a disabled connector still reads Disabled", () => {
    expect(healthLabel({ ...thingsUnavailable, enabled: false })).toBe(
      "Disabled"
    )
  })
  test("healthy, degraded and open keep their labels", () => {
    expect(healthLabel(gmail)).toBe("Healthy")
    expect(healthLabel(driveDegraded)).toBe("Paused")
    expect(healthLabel(protonMailOpen)).toBe("Paused")
  })
  test("the notice names every unavailable connector in order", () => {
    expect(
      sessionNotice([
        thingsUnavailable,
        gmail,
        appleUnavailable,
        filesUnavailable,
      ])
    ).toBe(
      "Things, Apple Calendar & Reminders and Local folders come back when you sign in on the Mac."
    )
    expect(sessionNotice([appleUnavailable, filesUnavailable])).toBe(
      "Apple Calendar & Reminders and Local folders come back when you sign in on the Mac."
    )
  })
  test("one connector takes the singular", () => {
    expect(sessionNotice([filesUnavailable])).toBe(
      "Local folders comes back when you sign in on the Mac."
    )
  })
  test("no notice without an unavailable enabled connector", () => {
    expect(sessionNotice([gmail, driveDegraded, protonMailOpen])).toBeNull()
    expect(sessionNotice([{ ...thingsUnavailable, enabled: false }])).toBeNull()
  })
})

describe("drift", () => {
  test("only a disabled connector with drift detail is disabled by drift", () => {
    expect(disabledByDrift(driveDrifted)).toBe(true)
    expect(disabledByDrift(driveDisabled)).toBe(false)
    expect(disabledByDrift({ ...driveDrifted, enabled: true })).toBe(false)
  })
})

describe("loadConnectors", () => {
  const read = (body: unknown) => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body)))
    )
    return loadConnectors(new AbortController().signal)
  }
  test("carries the gate's asOf", async () => {
    expect(await read({ connectors: [gmail], asOf: AS_OF })).toEqual({
      status: "ready",
      connectors: [gmail],
      asOf: AS_OF,
    })
  })
  test("carries no asOf when the gate sent none", async () => {
    expect(await read({ connectors: [gmail] })).toEqual({
      status: "ready",
      connectors: [gmail],
    })
  })
})

describe("loadSyncStatus", () => {
  const read = (respond: () => Promise<Response>) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(respond))
    return loadSyncStatus(new AbortController().signal)
  }
  const failed = {
    name: "gmail",
    outcome: "failed",
    at: "2026-10-18T11:21:00.000Z",
    reason: "entity_required",
  }
  test("carries core's outcomes as sent", async () => {
    expect(
      await read(() => Promise.resolve(Response.json({ connectors: [failed] })))
    ).toEqual([failed])
  })
  test("reads nothing from a response that is not the schema, such as free text for a reason", async () => {
    expect(
      await read(() =>
        Promise.resolve(
          Response.json({
            connectors: [
              { ...failed, reason: "mailbox owner@example.invalid" },
            ],
          })
        )
      )
    ).toEqual([])
  })
  test("reads nothing when core refuses", async () => {
    expect(
      await read(() => Promise.resolve(new Response(null, { status: 503 })))
    ).toEqual([])
  })
  test("reads nothing when core is unreachable", async () => {
    expect(await read(() => Promise.reject(new TypeError("network")))).toEqual(
      []
    )
  })
})

describe("syncFailureMessage", () => {
  test("a missing entity reads as such, and any other failure as a failed sync", () => {
    expect(syncFailureMessage("entity_required")).toBe(
      "No entity for this account"
    )
    expect(syncFailureMessage("run_failed")).toBe("Last sync failed")
  })
})

describe("catalogRows", () => {
  test("lists the nine built-in connectors in catalog order when the gate reports none", () => {
    expect(catalogRows([]).map((row) => row.name)).toEqual([
      "Gmail",
      "Drive",
      "Proton Mail (Bridge)",
      "Proton Calendar (invitations via Bridge)",
      "SimpleFIN",
      "Local folders",
      "Things",
      "Apple Calendar & Reminders",
      "Messages",
    ])
  })
  test("attaches the gate's row by name, whatever order the gate sent", () => {
    const rows = catalogRows([protonMailOpen, gmail])
    expect(rows.find((row) => row.id === "gmail")?.connector).toBe(gmail)
    expect(rows.find((row) => row.id === "proton-mail")?.connector).toBe(
      protonMailOpen
    )
    expect(rows.find((row) => row.id === "drive")?.connector).toBeUndefined()
  })
  test("a connector the catalog does not know follows the catalog, under its own name", () => {
    const unknown = { ...gmail, name: "future-thing" }
    const rows = catalogRows([unknown])
    expect(rows).toHaveLength(10)
    expect(rows.at(-1)).toMatchObject({
      id: "future-thing",
      name: "future-thing",
      setup: null,
      connector: unknown,
    })
  })
  test("Admin-set-up connectors point at their card; Local folders is managed; Messages has no setup", () => {
    const setups = Object.fromEntries(
      catalogRows([]).map((row) => [row.id, row.setup])
    )
    expect(setups["gmail"]).toEqual({
      href: "/admin/connectors#connector-gmail",
      connectedLabel: "Reconnect",
    })
    expect(setups["proton-calendar"]).toEqual({
      href: "/admin/connectors#connector-proton-mail",
      connectedLabel: "Reconnect",
    })
    expect(setups["files"]).toEqual({
      href: "/admin/connectors#connector-files",
      connectedLabel: "Manage",
    })
    expect(setups["things"]).toEqual({
      href: "/admin/connectors#connector-things",
      connectedLabel: "Reconnect",
    })
    expect(setups["apple-eventkit"]).toEqual({
      href: "/admin/connectors#connector-apple-eventkit",
      connectedLabel: "Reconnect",
    })
    expect(setups["messages"]).toEqual({
      href: "/admin/connectors#connector-messages",
      connectedLabel: "Manage",
    })
  })
  test("SimpleFIN has a display name, and the anchor is the gate name behind a prefix", () => {
    expect(displayName("simplefin")).toBe("SimpleFIN")
    expect(connectorAnchor("simplefin")).toBe("connector-simplefin")
  })
})
