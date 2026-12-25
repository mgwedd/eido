import { describe, expect, test, vi } from "vitest"
import {
  breakerLabel,
  disabledByDrift,
  displayName,
  loadConnectors,
  loadSyncStatus,
  catalogRows,
  invitationsWait,
  sendingAccounts,
} from "../lib/connectors"
import { connector } from "./fixtures/connections"
import {
  AS_OF,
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
  test("breaker follows health", () => {
    expect(breakerLabel("healthy")).toBe("Closed")
    expect(breakerLabel("degraded")).toBe("Backing off")
    expect(breakerLabel("open")).toBe("Open")
  })
})

describe("invitations through Bridge", () => {
  test("invitations wait only on an unhealthy calendar row", () => {
    expect(invitationsWait(protonCalendarOpen)).toBe(true)
    expect(invitationsWait({ ...protonCalendarOpen, health: "healthy" })).toBe(
      false
    )
    expect(invitationsWait(protonMailOpen)).toBe(false)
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

describe("catalogRows", () => {
  test("lists the nine built-in connectors in catalog order when the gate reports none", () => {
    expect(catalogRows([]).map((row) => row.name)).toEqual([
      "Gmail",
      "Google Drive",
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
  test("every connector is set up in Connections, opened at it; Messages is set up on the Mac", () => {
    expect(
      Object.fromEntries(
        catalogRows([]).map((row) => [row.id, row.setup?.href ?? null])
      )
    ).toEqual({
      gmail: "/?open=connections&connector=gmail",
      drive: "/?open=connections&connector=drive",
      "proton-mail": "/?open=connections&connector=proton-mail",
      "proton-calendar": "/?open=connections&connector=proton-mail",
      simplefin: "/?open=connections&connector=simplefin",
      files: "/?open=connections&connector=files",
      things: "/?open=connections&connector=things",
      "apple-eventkit": "/?open=connections&connector=apple-eventkit",
      messages: null,
    })
  })
})

describe("sendingAccounts", () => {
  const sender = connector("gmail", { accountEmail: "a@x.invalid" })
  const stored = (credentialStored: boolean) => ({
    gmail: { clientIdConfigured: true, credentialStored },
  })

  test("names each mail connection that can send, and nothing else", () => {
    expect(
      sendingAccounts({
        connectors: [sender, connector("proton-mail"), connector("drive")],
        googleTargets: stored(true),
      })
    ).toEqual([
      { name: "Gmail", address: "a@x.invalid" },
      { name: "Proton Mail" },
    ])
  })

  test("a Gmail that may only read does not send", () => {
    expect(
      sendingAccounts({ connectors: [sender], googleTargets: stored(false) })
    ).toEqual([])
  })

  test("one that is off does not send, and one whose newer setup waits says so", () => {
    const update = {
      manifestHash: "a".repeat(64),
      added: ["send_message"],
      removed: [],
    }
    expect(
      sendingAccounts({
        connectors: [
          { ...sender, enabled: false },
          connector("proton-mail", { update }),
        ],
      })
    ).toEqual([{ name: "Proton Mail", waits: true }])
  })
})
