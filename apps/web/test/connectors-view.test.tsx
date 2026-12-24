// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { stubIphone } from "./platform"
import { repinConnector } from "../lib/connector-repin"
import { ConnectorsView } from "../components/connectors-view"
import { formatDateTime } from "../lib/connectors"
import {
  AS_OF,
  drive,
  driveDegraded,
  driveDisabled,
  driveDrifted,
  driveNoEntity,
  gmail,
  gmailNoEntity,
  gmailSynced,
  personalEntity,
  macOfflineConnectors,
  protonMailOpen,
  protonNoEntity,
  rentalEntity,
  sharedBridgeOpen,
  thingsRunFailed,
  thingsUnavailable,
} from "./fixtures/connectors"

vi.mock("../lib/connector-repin", () => ({ repinConnector: vi.fn() }))
const repin = vi.mocked(repinConnector)

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  repin.mockReset()
})

async function render() {
  await act(async () => {
    root.render(<ConnectorsView />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const respond = (body: unknown, status = 200) =>
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body, { status })))
  )

const cards = () => [...container.querySelectorAll('[role="group"]')]
const cardFor = (title: string) =>
  cards().find((c) => c.querySelector("h2")?.textContent === title)
/** Opens every card's Details, where the gate's own words are. */
const openDetails = () =>
  act(() => {
    for (const trigger of container.querySelectorAll<HTMLButtonElement>(
      '[data-slot="collapsible-trigger"]'
    ))
      trigger.click()
  })

test("reads the gate's connector settings and merges them into the catalog", async () => {
  const fetchMock = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ connectors: [gmail, driveDegraded] }))
  )
  vi.stubGlobal("fetch", fetchMock)
  await render()
  expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/gate/connector-settings")
  expect(cards().map((c) => c.querySelector("h2")?.textContent)).toEqual([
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
  const drive = cardFor("Drive")!
  expect(drive.textContent).toContain("Paused")
  expect(drive.textContent).toContain("Google did not answer. Eido tries again")
  for (const internal of ["Backing off", "timeout", "Failures", "Manifest"])
    expect(drive.textContent).not.toContain(internal)
  openDetails()
  expect(drive.textContent).toContain("Backing off")
  expect(drive.textContent).toContain("Last error: timeout")
  expect(drive.textContent).toContain("Failures1")
  expect(
    drive.querySelector("time[datetime='2026-10-18T12:05:00.000Z']")
  ).not.toBeNull()
  expect(cardFor("Gmail")!.textContent).toContain("Healthy")
  expect(cardFor("Gmail")!.textContent).toContain("None scheduled")
})

test("an offline Mac is said once, and the connectors it stops give no reason of their own", async () => {
  respond({ connectors: [...macOfflineConnectors, protonMailOpen] })
  await render()
  const said = container.textContent?.split("Your Mac is offline.").length
  expect(said).toBe(2)
  for (const title of ["Gmail", "SimpleFIN"]) {
    const card = cardFor(title)!
    expect(card.textContent).toContain("Paused")
    expect(card.querySelector('[data-slot="connector-problem"]')).toBeNull()
  }
  // Bridge is an app on the Mac, so it keeps its own.
  expect(cardFor("Proton Mail (Bridge)")!.textContent).toContain(
    "Open Proton Mail Bridge on the Mac."
  )
})

test("stopping Bridge shows Proton Mail and Proton Calendar paused, the others healthy", async () => {
  respond({ connectors: sharedBridgeOpen })
  await render()
  openDetails()
  for (const title of [
    "Proton Mail (Bridge)",
    "Proton Calendar (invitations via Bridge)",
  ]) {
    const card = cardFor(title)!
    expect(card.textContent).toContain("Paused")
    expect(card.textContent).toContain("Open Proton Mail Bridge on the Mac.")
    expect(card.textContent).toContain("Failures3")
    expect(card.textContent).toContain("Last error: handshake_failed")
  }
  expect(cardFor("Gmail")!.textContent).toContain("Healthy")
  expect(cardFor("Drive")!.textContent).toContain("Healthy")
  expect(container.textContent).toContain(
    "Proton Bridge is paused. Proton Mail and Proton Calendar invitations wait."
  )
  expect(
    cardFor("Proton Calendar (invitations via Bridge)")!.textContent
  ).toContain("Invitations wait while Bridge is paused.")
  expect(cardFor("Proton Mail (Bridge)")!.textContent).not.toContain(
    "Invitations wait"
  )
})

test("a disabled connector shows as disabled, not healthy", async () => {
  respond({ connectors: [gmail, driveDisabled] })
  await render()
  const drive = cardFor("Drive")!
  expect(drive.textContent).toContain("Disabled")
  expect(drive.textContent).not.toContain("Healthy")
})

test("a refused sign-in says to sign in again, never to pin again", async () => {
  respond({ connectors: [{ ...driveDisabled, lastError: "auth_failed" }] })
  await render()
  const card = cardFor("Drive")!
  expect(
    card.querySelector('[data-slot="connector-problem"]')?.textContent
  ).toBe("Google refused Eido's access. Sign in again.")
  expect(card.textContent).not.toContain("pin")
  expect(card.querySelector("a")?.textContent).toBe("Reconnect")
})

test("a connector whose credential was removed reads Not connected", async () => {
  respond({ connectors: [{ ...gmail, credentialStored: false }] })
  await render()
  expect(cardFor("Gmail")!.textContent).toBe("GmailNot connectedConnect")
  expect(container.querySelector('[data-slot="count"]')?.textContent).toBe(
    "0 of 9 connected"
  )
})

test("a link to one connector scrolls to its card once the cards are there", async () => {
  const seen: string[] = []
  const scroll = vi
    .spyOn(Element.prototype, "scrollIntoView")
    .mockImplementation(function (this: Element) {
      seen.push(this.id)
    })
  window.location.hash = "#connector-drive"
  respond({ connectors: [driveDrifted] })
  await render()
  expect(seen).toEqual(["connector-drive"])
  window.location.hash = ""
  scroll.mockRestore()
})

test("with nothing pinned, every catalog connector reads Not connected and reaches its setup", async () => {
  respond({ connectors: [], asOf: AS_OF })
  await render()
  const expected: [string, string | null][] = [
    ["Gmail", "/admin/connectors#connector-gmail"],
    ["Drive", "/admin/connectors#connector-drive"],
    ["Proton Mail (Bridge)", "/admin/connectors#connector-proton-mail"],
    [
      "Proton Calendar (invitations via Bridge)",
      "/admin/connectors#connector-proton-mail",
    ],
    ["SimpleFIN", "/admin/connectors#connector-simplefin"],
    ["Local folders", "/admin/connectors#connector-files"],
    ["Things", "/admin/connectors#connector-things"],
    [
      "Apple Calendar & Reminders",
      "/admin/connectors#connector-apple-eventkit",
    ],
    ["Messages", "/admin/connectors#connector-messages"],
  ]
  expect(
    cards().map((card) => [
      card.querySelector("h2")?.textContent,
      card.querySelector("a")?.getAttribute("href") ?? null,
    ])
  ).toEqual(expected)
  for (const card of cards()) {
    expect(card.textContent).toContain("Not connected")
  }
  expect(container.querySelector("a")?.textContent).toBe("Connect")
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "0 of 9 connected"
  )
  expect(container.textContent).not.toContain("No connectors are configured.")
})

test("a connected provider keeps the gate's health and offers Reconnect, or Manage for Local folders", async () => {
  respond({ connectors: [gmail, { ...drive, name: "files" }] })
  await render()
  const gmailCard = cardFor("Gmail")!
  expect(gmailCard.textContent).toContain("Healthy")
  expect(gmailCard.textContent).not.toContain("Not connected")
  const reconnect = gmailCard.querySelector("a")!
  expect(reconnect.textContent).toBe("Reconnect")
  expect(reconnect.getAttribute("href")).toBe(
    "/admin/connectors#connector-gmail"
  )
  const folders = cardFor("Local folders")!.querySelector("a")!
  expect(folders.textContent).toBe("Manage")
  expect(folders.getAttribute("href")).toBe("/admin/connectors#connector-files")
})

test("a connected Things keeps the gate's state and offers Reconnect on its Admin card", async () => {
  respond({ connectors: [thingsUnavailable] })
  await render()
  const things = cardFor("Things")!
  expect(things.textContent).toContain("Your Mac is signed out.")
  const reconnect = things.querySelector("a")!
  expect([reconnect.textContent, reconnect.getAttribute("href")]).toEqual([
    "Reconnect",
    "/admin/connectors#connector-things",
  ])
})

test("a connector the catalog does not know is listed as sent, after the catalog", async () => {
  respond({ connectors: [{ ...gmail, name: "future-thing" }] })
  await render()
  expect(cards().at(-1)?.querySelector("h2")?.textContent).toBe("future-thing")
  expect(cards().at(-1)?.querySelector("a")).toBeNull()
})

test("the page has no controls other than setup links, Details, Retry and re-pin, and renders no inputs", async () => {
  respond({ connectors: sharedBridgeOpen })
  await render()
  expect(
    [...container.querySelectorAll("button, input, select, textarea")].map(
      (control) => control.textContent
    )
  ).toEqual(["Details", "Details", "Details", "Details"])
  expect(
    [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))
  ).toEqual([
    "/admin/connectors#connector-proton-mail",
    "/admin/connectors#connector-proton-mail",
    "/admin/connectors#connector-gmail",
    "/admin/connectors#connector-drive",
    "/admin/connectors#connector-simplefin",
    "/admin/connectors#connector-files",
    "/admin/connectors#connector-things",
    "/admin/connectors#connector-apple-eventkit",
    "/admin/connectors#connector-messages",
  ])
})

test("a connector that needs the owner is the first card, since its alert does not say which", async () => {
  respond({
    connectors: [gmail, { ...driveDisabled, lastError: "auth_failed" }],
  })
  await render()
  expect(cards()[0]?.querySelector("h2")?.textContent).toBe("Drive")
  expect(cards()[1]?.querySelector("h2")?.textContent).toBe("Gmail")
  respond({ connectors: [gmail] })
  act(() => root.unmount())
  root = createRoot(container)
  await render()
  expect(cards()[0]?.querySelector("h2")?.textContent).toBe("Gmail")
})

test("a gate error shows the error message with Retry", async () => {
  respond({}, 500)
  await render()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not read connector status from the gate."
  )
  expect(container.querySelector("button")?.textContent).toBe("Retry")
})

test("a malformed response is an error, not a list", async () => {
  respond({ connectors: [{ name: "gmail" }] })
  await render()
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  expect(cards()).toHaveLength(0)
})

test("retry reads again", async () => {
  respond({}, 500)
  await render()
  respond({ connectors: [gmail] })
  await act(async () => {
    container.querySelector("button")!.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(cardFor("Gmail")!.textContent).toContain("Healthy")
})

test("offline renders no rows and nothing is written to browser storage", async () => {
  respond({ connectors: sharedBridgeOpen })
  await render()
  expect(cardFor("Proton Mail (Bridge)")!.textContent).toContain("Paused")
  expect(localStorage.length).toBe(0)
  expect(sessionStorage.length).toBe(0)
  act(() => root.unmount())
  root = createRoot(container)
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.reject(new TypeError("network")))
  )
  await render()
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Offline. Connector status is not stored on this device."
  )
  expect(container.querySelector("button")?.textContent).toBe("Retry")
  expect(cards()).toHaveLength(0)
  expect(container.textContent).not.toContain("Gmail")
  expect(localStorage.length).toBe(0)
  expect(sessionStorage.length).toBe(0)
})

test("an expired session goes to unlock", async () => {
  const replace = vi.fn()
  vi.stubGlobal("location", { pathname: "/connectors", search: "", replace })
  respond({}, 401)
  await render()
  expect(replace).toHaveBeenCalledOnce()
})

test("the header shows the gate's asOf, not the browser's fetch time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"))
  try {
    respond({ connectors: [gmail], asOf: AS_OF })
    await render()
  } finally {
    vi.useRealTimers()
  }
  const header = container.querySelector("h1")?.nextElementSibling?.textContent
  expect(header).toBe(`Status as of ${formatDateTime(AS_OF)}`)
  expect(header).not.toContain("2030")
})

test("no data time is shown when the gate sends no asOf", async () => {
  respond({ connectors: [gmail] })
  await render()
  expect(container.querySelector("h1")?.nextElementSibling?.textContent).toBe(
    ""
  )
})

test("a healthy connector shows its last sync and manifest hash", async () => {
  respond({ connectors: [gmail] })
  await render()
  openDetails()
  const card = cardFor("Gmail")!
  expect(
    card.querySelector("time[datetime='2026-10-18T11:28:00.000Z']")?.textContent
  ).toBe(formatDateTime("2026-10-18T11:28:00.000Z"))
  expect(card.textContent).toContain("Last sync")
  expect(card.textContent).toContain(gmail.manifestHash)
  expect(card.textContent).not.toContain("Manifest drift")
})

test("a connector without lastSuccessAt shows no last sync", async () => {
  respond({ connectors: [drive] })
  await render()
  openDetails()
  const card = cardFor("Drive")!
  expect(card.textContent).not.toContain("Last sync")
  expect(card.textContent).toContain(drive.manifestHash)
})

test("an open connector shows its manifest hash beside the failure detail", async () => {
  respond({ connectors: sharedBridgeOpen })
  await render()
  openDetails()
  const card = cardFor("Proton Mail (Bridge)")!
  expect(card.textContent).toContain(protonMailOpen.manifestHash)
  expect(card.textContent).not.toContain("Last sync")
  expect(card.textContent).not.toContain("Manifest drift")
})

test("a drift-disabled connector lists added and removed tools and reads unlike a manual disable", async () => {
  respond({ connectors: [driveDrifted] })
  await render()
  const card = cardFor("Drive")!
  expect(card.textContent).toContain(
    "What Drive can do changed since you approved it. Review the change to turn it back on."
  )
  const drift = card.querySelector("section")!
  expect(drift.textContent).toContain("Manifest drift")
  expect([...drift.querySelectorAll("li")].map((li) => li.textContent)).toEqual(
    ["+ drive.move_bulk", "- drive.save"]
  )
})

test("a newer setup is shown on a connector that keeps working, and signed as what it allows", async () => {
  const update = {
    manifestHash: "e".repeat(64),
    added: ["send: POST mail.example.invalid/send"],
    removed: ["label"],
  }
  respond({ connectors: [{ ...gmail, update }] })
  repin.mockResolvedValueOnce({ ok: true })
  await render()
  const section = container.querySelector(
    'section[aria-label^="New setup, Gmail"]'
  )!
  expect(section.textContent).toContain(
    "Everything keeps working as it is, and these changes start once you approve them."
  )
  expect(
    [...section.querySelectorAll("li")].map((li) => li.textContent)
  ).toEqual(["+ send: POST mail.example.invalid/send", "- label"])
  expect(container.textContent).not.toContain("Manifest drift")
  await act(async () => {
    section.querySelector("button")!.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(repin).toHaveBeenCalledWith("gmail", update, {
    shown: update.manifestHash,
  })
})

test("a connector that is off offers no newer setup beside its own problem", async () => {
  respond({
    connectors: [
      {
        ...driveDisabled,
        update: { manifestHash: "e".repeat(64), added: ["x"], removed: [] },
      },
    ],
  })
  await render()
  expect(container.textContent).not.toContain("new setup")
})

test("a manually disabled connector shows no drift section", async () => {
  respond({ connectors: [driveDisabled] })
  await render()
  const card = cardFor("Drive")!
  expect(card.querySelector("section")).toBeNull()
  expect(card.textContent).toContain(
    "Eido turned Drive off. It stays off until its access is approved again."
  )
  expect(card.textContent).not.toContain("tool manifest changed")
})

test("a connector that is not drift-disabled has no re-pin action", async () => {
  respond({ connectors: [driveDisabled, gmail] })
  await render()
  expect(container.textContent).not.toContain("Review and re-pin")
})

test("Review and re-pin signs, then reloads the connectors so the card shows enabled", async () => {
  let reads = 0
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.endsWith("/repin")) return Promise.resolve(Response.json({}))
    if (url.endsWith("/sync-status"))
      return Promise.resolve(Response.json({ connectors: [] }))
    reads += 1
    return Promise.resolve(
      Response.json({ connectors: [reads === 1 ? driveDrifted : drive] })
    )
  })
  vi.stubGlobal("fetch", fetchMock)
  repin.mockResolvedValueOnce({ ok: true })
  await render()
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Review and re-pin"
  )!
  await act(async () => {
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(repin).toHaveBeenCalledWith("drive", driveDrifted.drift)
  expect(reads).toBe(2)
  expect(container.textContent).not.toContain("Review and re-pin")
  expect(cardFor("Drive")!.textContent).not.toContain("Disabled")
})

test("a refused re-pin shows the message, keeps the connector disabled and re-enables the button", async () => {
  respond({ connectors: [driveDrifted] })
  repin.mockResolvedValueOnce({
    ok: false,
    message: "The gate refused the signature. The old pin is unchanged.",
  })
  await render()
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Review and re-pin"
  )!
  await act(async () => {
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "The gate refused the signature. The old pin is unchanged."
  )
  expect(cardFor("Drive")!.textContent).toContain("Disabled")
  expect(button.disabled).toBe(false)
})

async function startRepin() {
  respond({ connectors: [driveDrifted] })
  repin.mockReturnValueOnce(new Promise(() => undefined))
  await render()
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Review and re-pin"
  )!
  await act(async () => {
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return button
}

const statusTexts = () =>
  [...container.querySelectorAll('[role="status"]')].map((n) => n.textContent)

test("while the passkey prompt is open the card says it is waiting for the passkey", async () => {
  const button = await startRepin()
  expect(statusTexts()).toContain("Waiting for your passkey…")
  expect(button.disabled).toBe(true)
})

test("on an iPhone the waiting card names Face ID", async () => {
  stubIphone()
  await startRepin()
  expect(statusTexts()).toContain("Waiting for Face ID…")
})

test("an expired session during re-pin sends the owner to unlock", async () => {
  respond({ connectors: [driveDrifted] })
  repin.mockResolvedValueOnce({ ok: false, expired: true })
  const replace = vi.fn()
  vi.stubGlobal("location", {
    ...window.location,
    replace,
    pathname: "/connectors",
    search: "",
    hash: "",
  })
  await render()
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Review and re-pin"
  )!
  await act(async () => {
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(replace).toHaveBeenCalledTimes(1)
  expect(String(replace.mock.calls[0]![0])).toContain("/unlock")
})

const requestUrl = (input: Parameters<typeof fetch>[0]): string =>
  input instanceof Request ? input.url : input.toString()

/** The gate's settings, and core's sync status (or a refusal when `core` is null). */
function respondWith(connectors: unknown[], core: unknown[] | null) {
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const url = requestUrl(input)
    if (url === "/api/core/connectors/sync-status")
      return core === null
        ? Promise.reject(new TypeError("network"))
        : Promise.resolve(Response.json({ connectors: core }))
    return Promise.resolve(Response.json({ connectors }))
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const syncLine = (title: string) =>
  cardFor(title)?.querySelector('[data-slot="sync-status"]')?.textContent
test("a connector that synced shows core's last sync time and no failure", async () => {
  const fetchMock = respondWith([gmail], [gmailSynced])
  await render()
  expect(
    fetchMock.mock.calls.map((call) => requestUrl(call[0])).sort()
  ).toEqual([
    "/api/core/connectors/sync-status",
    "/api/gate/connector-settings",
  ])
  openDetails()
  const card = cardFor("Gmail")!
  expect(card.textContent).toContain(
    `Last core sync${formatDateTime(gmailSynced.at)}`
  )
  expect(
    card.querySelector(`time[datetime='${gmailSynced.at}']`)
  ).not.toBeNull()
  expect(syncLine("Gmail")).toBeUndefined()
})

const questionIn = (title: string) =>
  cardFor(title)?.querySelector('[data-slot="entity-question"]')

/** Opens the entity select on a card and clicks the option with this name. */
async function pickEntity(title: string, name: string) {
  const trigger =
    questionIn(title)?.querySelector<HTMLElement>('[role="combobox"]')
  expect(trigger, `no entity select on ${title}`).toBeDefined()
  await act(async () => {
    trigger?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  const option = [
    ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((o) => o.textContent === name)
  expect(option, `no option "${name}"`).toBeDefined()
  await act(async () => {
    option?.click()
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
  })
}

type EntityCore = {
  entities: unknown[]
  defaultEntityId: string | null
  /** The status core answers the default-entity write with. */
  putStatus?: number
}

/** Core with sync failures plus the entity routes the owner question reads and writes. */
function respondWithEntities(
  connectors: unknown[],
  core: unknown[],
  entityCore: EntityCore
) {
  const writes: { method: string; url: string; body: unknown }[] = []
  const fetchMock = vi.fn<typeof fetch>((input, init) => {
    const url = requestUrl(input)
    const method = init?.method ?? "GET"
    if (url === "/api/core/connectors/sync-status")
      return Promise.resolve(Response.json({ connectors: core }))
    if (url === "/api/core/entities")
      return Promise.resolve(Response.json({ entities: entityCore.entities }))
    if (url === "/api/core/default-entity" && method === "GET")
      return Promise.resolve(
        Response.json({ entityId: entityCore.defaultEntityId })
      )
    if (url === "/api/core/default-entity" && method === "PUT") {
      const body: unknown = JSON.parse(
        typeof init?.body === "string" ? init.body : "null"
      )
      writes.push({ method, url, body })
      if (entityCore.putStatus !== undefined && entityCore.putStatus !== 200)
        return Promise.resolve(
          Response.json(
            { error: { code: "not_found", message: "no such entity" } },
            { status: entityCore.putStatus }
          )
        )
      return Promise.resolve(Response.json(body))
    }
    return Promise.resolve(Response.json({ connectors }))
  })
  vi.stubGlobal("fetch", fetchMock)
  return writes
}

test("Gmail, Drive and Proton Mail with no entity ask the owner which entity, listing the entities", async () => {
  respondWithEntities(
    [gmail, drive, protonMailOpen],
    [gmailNoEntity, driveNoEntity, protonNoEntity],
    { entities: [personalEntity, rentalEntity], defaultEntityId: null }
  )
  await render()
  for (const title of ["Gmail", "Drive", "Proton Mail (Bridge)"]) {
    expect([title, syncLine(title)]).toEqual([
      title,
      "No entity for this account",
    ])
    expect(questionIn(title)?.textContent).toContain(
      "Which entity do these accounts belong to?"
    )
    expect(
      questionIn(title)?.querySelector('[data-slot="select-value"]')
        ?.textContent
    ).toBe("Choose an entity")
  }
  await act(async () => {
    questionIn("Gmail")
      ?.querySelector<HTMLElement>('[role="combobox"]')
      ?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(
    [...document.body.querySelectorAll('[role="option"]')].map(
      (o) => o.textContent
    )
  ).toEqual(["Personal", "Rental"])
})

test("picking an entity saves it as the default entity, and says so", async () => {
  const writes = respondWithEntities([gmail], [gmailNoEntity], {
    entities: [personalEntity, rentalEntity],
    defaultEntityId: null,
  })
  await render()
  await pickEntity("Gmail", "Rental")
  expect(writes).toEqual([
    {
      method: "PUT",
      url: "/api/core/default-entity",
      body: { entityId: rentalEntity.id },
    },
  ])
  expect(
    questionIn("Gmail")?.querySelector('[data-slot="select-value"]')
      ?.textContent
  ).toBe("Rental")
  expect(
    questionIn("Gmail")?.querySelector('[data-slot="entity-question-status"]')
      ?.textContent
  ).toBe("Saved. Rental applies when Gmail syncs next.")
})

test("a refused pick shows an error and does not claim it saved", async () => {
  respondWithEntities([gmail], [gmailNoEntity], {
    entities: [personalEntity],
    defaultEntityId: null,
    putStatus: 404,
  })
  await render()
  await pickEntity("Gmail", "Personal")
  expect(
    questionIn("Gmail")?.querySelector('[data-slot="entity-question-error"]')
      ?.textContent
  ).toBe("Not saved. Retry.")
  expect(questionIn("Gmail")?.textContent).not.toContain("Saved")
  expect(
    questionIn("Gmail")?.querySelector('[data-slot="select-value"]')
      ?.textContent
  ).toBe("Choose an entity")
})

test("with no entities the question points to Profile and offers no pick", async () => {
  respondWithEntities([gmail], [gmailNoEntity], {
    entities: [],
    defaultEntityId: null,
  })
  await render()
  const card = cardFor("Gmail")!
  expect(questionIn("Gmail")).toBeNull()
  expect(card.textContent).toContain("Add an entity in Profile first.")
  expect(
    card.querySelector<HTMLAnchorElement>('a[href="/profile"]')?.textContent
  ).toBe("Open Profile")
})

test("a failed sync adds nothing to a problem that already explains it", async () => {
  respondWith([thingsUnavailable], [thingsRunFailed])
  await render()
  expect(cardFor("Things")!.textContent).toContain("Your Mac is signed out.")
  expect(cardFor("Things")!.textContent).not.toContain("Last sync failed")
})

test("a failed sync with any other reason says so, without an entity question", async () => {
  respondWith([{ ...drive, name: "things" }], [thingsRunFailed])
  await render()
  expect(syncLine("Things")).toBe("Last sync failed")
  expect(questionIn("Things")).toBeNull()
})

test("an outcome shows only on its own connector's card", async () => {
  respondWith([gmail, drive], [gmailNoEntity])
  await render()
  expect(syncLine("Gmail")).toBe("No entity for this account")
  expect(syncLine("Drive")).toBeUndefined()
  expect(cardFor("Drive")!.textContent).not.toContain("Last core sync")
})

test("with core unreachable the gate's status still shows and no outcome is claimed", async () => {
  respondWith([gmail], null)
  await render()
  expect(cardFor("Gmail")!.textContent).toContain("Healthy")
  expect(syncLine("Gmail")).toBeUndefined()
  expect(cardFor("Gmail")!.textContent).not.toContain("Last core sync")
})
