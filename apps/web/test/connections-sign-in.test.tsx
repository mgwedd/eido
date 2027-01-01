// @vitest-environment happy-dom
import { fact } from "@eido/schemas"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ConnectionsView } from "../components/connections-view"
import { OpenThingProvider } from "../components/things/context"
import { repinConnector } from "../lib/connector-repin"
import { AdminProvider } from "../components/admin-step-up"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  FLOW,
  GOOGLE_URL,
  PIN,
  bridgePrepared,
  connectPrepared,
  drive,
  fakeGate,
  gmail,
  gmailWithAccount,
  googlePrepared,
  json,
  protonRemoved,
  protonWithPassword,
  sealedHealth,
  simplefinPrepared,
  simplefin,
  simplefinDegraded,
  simplefinDrifted,
  things,
  type Call,
} from "./fixtures/admin-connectors"
import { driveEmpty, passUnset } from "./fixtures/connections"
import { setup, told } from "./fixtures/setup"

vi.mock("../lib/connector-repin", () => ({ repinConnector: vi.fn() }))
const repin = vi.mocked(repinConnector)

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const router = { push: vi.fn() }
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
}))

const FUTURE = "2099-01-01T00:00:00.000Z"
const SECRET = "typed-secret-77"
const ROOT = {
  id: "docs",
  root: { path: "/x", dev: "1", ino: "2", trashDir: ".t" },
}

let container: HTMLElement
let root: Root
const navigate = vi.fn()
const open = vi.fn()

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  navigate.mockReset()
  open.mockReset()
  repin.mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  window.history.replaceState(null, "", "/")
})

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) {
    await act(async () => {
      await tick(10)
    })
  }
}

const prompting = () => document.body.textContent?.includes("Sign this change")

/** Waits for the sign prompt, signs, and waits for it to close and the outcome to land. */
async function sign() {
  await waitFor(() => prompting() === true)
  await click(document.body, "Sign with passkey")
  await waitFor(() => prompting() !== true)
  await settle()
}

async function settle() {
  await act(async () => {
    await tick(10)
  })
}

type Extra = Record<string, (call: Call) => Response | Promise<Response>>

function stubGate(
  connectors: unknown[],
  extra: Extra = {},
  roots: unknown[] = [ROOT, ROOT, ROOT]
) {
  const gate = fakeGate({
    "GET /connector-settings": () => json(200, { connectors }),
    "GET /file-roots": () => json(200, { roots }),
    "GET /pass": () => json(200, passUnset),
    "GET /proton-drive": () => json(200, driveEmpty),
    "GET /auth/step-up": () => json(200, { expiresAt: FUTURE }),
    ...extra,
  })
  vi.stubGlobal("fetch", gate.fetch)
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  return gate
}

/** Opens Connections full size at one connection, as a link to it does. */
async function render(connector: string, params: Record<string, string> = {}) {
  act(() => {
    root.render(
      <OpenThingProvider value={open}>
        <AdminProvider>
          <ConnectionsView
            params={{ connector, ...params }}
            size="full"
            navigate={navigate}
          />
        </AdminProvider>
      </OpenThingProvider>
    )
  })
  await settle()
  await settle()
}

/** The chosen connection's part of the card. */
const panel = () => {
  const found = container.querySelector<HTMLElement>("section[aria-label]")
  if (found === null) throw new Error("no connection is shown")
  return found
}

/** The row with this title, for a button that stands beside it. */
const row = (title: string) => {
  const found = [...panel().querySelectorAll("div")].find(
    (div) =>
      div.className.includes("min-h-12") &&
      div.textContent?.startsWith(title) === true
  )
  if (found === undefined) throw new Error(`no row ${title}`)
  return found
}

/** A button by its words; a node of the graph is its name and status, "Gmail Stopped". */
function button(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  )
  if (found === undefined) throw new Error(`no button ${name}`)
  return found
}

async function click(scope: ParentNode, name: string) {
  await act(async () => {
    button(scope, name).click()
    await tick(10)
  })
}

const input = (scope: ParentNode, label: string) => {
  const labelled = [...scope.querySelectorAll("label")].find(
    (l) => l.textContent === label
  )
  const found =
    labelled &&
    scope.querySelector<HTMLInputElement>(`#${CSS.escape(labelled.htmlFor)}`)
  if (!found) throw new Error(`no field ${label}`)
  return found
}

const submit = async (scope: ParentNode) => {
  await act(async () => {
    scope
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await tick(10)
  })
}

function typeInto(field: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )
  act(() => {
    descriptor?.set?.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

const countOf = (gate: { calls: Call[] }, path: string) =>
  gate.calls.filter((c) => c.path === path).length

const alertText = (scope: ParentNode = panel()) =>
  scope.querySelector('[role="alert"]')?.textContent

describe("remove", () => {
  it("asks first, and Cancel sends nothing", async () => {
    const gate = stubGate([gmailWithAccount])
    await render("gmail")
    expect(panel().textContent).toContain("owner@example.invalid")
    expect(panel().textContent).toContain("gmail.readonly, gmail.modify")
    await click(panel(), "Remove")
    expect(document.body.textContent).toContain("Remove Gmail?")
    expect(document.body.textContent).toContain(
      "DeletedGmail's tokens in the vault"
    )
    expect(document.body.textContent).toContain("KeptMail already indexed")
    await click(document.body, "Cancel")
    expect(gate.calls.some((c) => c.path.endsWith("/remove"))).toBe(false)
    expect(document.body.textContent).not.toContain("Remove Gmail?")
  })

  it("posts the remove, says so and reads the list again", async () => {
    let removed = false
    const gate = stubGate([], {
      "GET /connector-settings": () =>
        json(200, { connectors: [{ ...gmail, credentialStored: !removed }] }),
      "POST /admin/connectors/gmail/remove": () => {
        removed = true
        return json(200, { connector: "gmail" })
      },
    })
    await render("gmail")
    await click(panel(), "Remove")
    await click(document.body, "Remove Gmail")
    await settle()
    expect(
      gate.calls.filter((c) => c.method === "POST").map((c) => c.path)
    ).toEqual(["/admin/connectors/gmail/remove"])
    expect(container.textContent).toContain("Gmail removed.")
    expect(countOf(gate, "/connector-settings")).toBe(2)
    expect(panel().textContent).toContain("Gmail is not connected")
    expect(() => button(panel(), "Remove")).toThrow()
  })

  it("needs no passkey, though none was given yet", async () => {
    const gate = stubGate([gmail], {
      "GET /auth/step-up": () => json(200, { expiresAt: null }),
      "POST /admin/connectors/gmail/remove": () =>
        json(200, { connector: "gmail" }),
    })
    await render("gmail")
    await click(panel(), "Remove")
    expect(document.body.textContent).not.toContain("passkey")
    await click(document.body, "Remove Gmail")
    expect(countOf(gate, "/admin/connectors/gmail/remove")).toBe(1)
    expect(document.body.textContent).not.toContain("Confirm it's you")
  })

  it("shows how long the step-up lasts", async () => {
    stubGate([gmail], {
      "GET /auth/step-up": () =>
        json(200, {
          expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
        }),
    })
    await render("gmail")
    expect(container.textContent).toMatch(
      /Unlocked with your passkey, [34]:\d\d left/
    )
  })

  it("says why when the gate refuses", async () => {
    stubGate([gmail], {
      "POST /admin/connectors/gmail/remove": () =>
        json(503, {
          code: "unavailable",
          message: "the gate has no vault configured",
        }),
    })
    await render("gmail")
    await click(panel(), "Remove")
    await click(document.body, "Remove Gmail")
    await waitFor(() => alertText(container) !== undefined)
    expect(alertText(container)).toBe(
      "Could not remove Gmail: the gate has no vault configured."
    )
  })

  it("uses a bottom sheet on a phone", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    stubGate([gmail])
    await render("gmail")
    await click(panel(), "Remove")
    expect(
      document.body.querySelector('[data-slot="sheet-content"]')
    ).not.toBeNull()
    expect(document.body.textContent).toContain("Remove Gmail?")
  })
})

describe("Google sign-in", () => {
  const prepareRoute = (stored: boolean) => ({
    "POST /admin/connectors/google/prepare": () =>
      json(200, {
        approval: googlePrepared("drive", "drive", "read"),
        clientSecretStored: stored,
      }),
    "POST /admin/connectors/google/start": () =>
      json(200, { authorizationUrl: GOOGLE_URL, flow: FLOW }),
  })

  it("signs and sends the browser to Google when the vault holds the client secret", async () => {
    const gate = stubGate([], prepareRoute(true))
    await render("drive")
    await click(panel(), "Connect")
    await sign()
    const start = gate.calls.find(
      (c) => c.path === "/admin/connectors/google/start"
    )
    expect(start?.body).toEqual({
      target: "drive",
      approval: {
        id: "control-1",
        nonce: "N".repeat(43),
        assertion: FAKE_ASSERTION,
      },
    })
    expect(navigate).toHaveBeenCalledWith(GOOGLE_URL)
    expect(panel().textContent).toContain("Opening Google…")
  })

  it("asks for the client secret first when the vault has none, and clears it after", async () => {
    const gate = stubGate([], prepareRoute(false))
    await render("drive")
    await click(panel(), "Connect")
    await waitFor(
      () => panel().textContent?.includes("Google client secret") === true
    )
    expect(gate.calls.some((c) => c.path.endsWith("/start"))).toBe(false)
    const field = input(panel(), "Google client secret")
    field.value = SECRET
    await submit(panel())
    await sign()
    const start = gate.calls.find(
      (c) => c.path === "/admin/connectors/google/start"
    )
    expect(start?.body).toMatchObject({ target: "drive", clientSecret: SECRET })
    expect(field.value).toBe("")
    expect(document.body.innerHTML).not.toContain(SECRET)
    expect(navigate).toHaveBeenCalledWith(GOOGLE_URL)
    // The sign-in is prepared again once the secret is there, so that finding it can take a while.
    expect(countOf(gate, "/admin/connectors/google/prepare")).toBe(2)
  })

  it("Cancel drops the secret prompt without signing", async () => {
    stubGate([], prepareRoute(false))
    await render("drive")
    await click(panel(), "Connect")
    await waitFor(
      () => panel().textContent?.includes("Google client secret") === true
    )
    await click(panel(), "Cancel")
    expect(button(panel(), "Connect")).toBeTruthy()
    expect(navigate).not.toHaveBeenCalled()
  })

  it("a sign-in Google refused is offered again as Sign in, a working one as Reconnect", async () => {
    stubGate([
      { ...gmail, enabled: false, lastError: "auth_failed" },
      { ...drive },
    ])
    await render("gmail")
    expect(panel().textContent).toContain("Gmail stopped")
    expect(button(panel(), "Sign in")).toBeTruthy()
    await click(container, "Google Drive Working")
    expect(button(panel(), "Reconnect")).toBeTruthy()
  })

  it("says why when the gate cannot start the sign-in", async () => {
    stubGate([], {
      "POST /admin/connectors/google/prepare": () =>
        json(503, {
          code: "unavailable",
          message: "Google sign-in is not configured on the gate",
        }),
    })
    await render("drive")
    await click(panel(), "Connect")
    await waitFor(() => alertText() !== undefined)
    expect(alertText()).toBe(
      "Could not start Google Drive: Google sign-in is not configured on the gate."
    )
  })

  it("says why when the signature is refused", async () => {
    stubGate([], {
      ...prepareRoute(true),
      "POST /admin/connectors/google/start": () =>
        json(403, { code: "verification_failed", message: "x" }),
    })
    await render("drive")
    await click(panel(), "Connect")
    await sign()
    await waitFor(() => alertText() !== undefined)
    expect(alertText()).toBe(
      "Could not connect Google Drive: your passkey was not accepted."
    )
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe("Gmail read-only client", () => {
  const settings = (connectors: unknown[], readConfigured: boolean) => ({
    "GET /connector-settings": () =>
      json(200, {
        connectors,
        googleTargets: {
          gmail: { clientIdConfigured: true },
          "gmail-read": { clientIdConfigured: readConfigured },
          drive: { clientIdConfigured: true },
        },
      }),
  })
  const readRoutes = (stored: boolean) => ({
    "POST /admin/connectors/google/prepare": () =>
      json(200, {
        approval: googlePrepared("gmail-read", "gmail", "read"),
        clientSecretStored: stored,
      }),
    "POST /admin/connectors/google/start": () =>
      json(200, { authorizationUrl: GOOGLE_URL, flow: FLOW }),
  })
  const READ = "Read-only sign-in"

  it("offers its own Reconnect beside the one that writes", async () => {
    stubGate([gmail], settings([gmail], true))
    await render("gmail")
    expect(button(row(READ), "Reconnect")).toBeTruthy()
    expect(button(row("Gmail is working"), "Reconnect")).toBeTruthy()
  })

  it("offers Connect when Gmail is not connected", async () => {
    stubGate([], settings([], true))
    await render("gmail")
    expect(button(row(READ), "Connect")).toBeTruthy()
  })

  it("leaves the control out when the gate has no read client ID", async () => {
    stubGate([gmail], settings([gmail], false))
    await render("gmail")
    expect(panel().textContent).not.toContain(READ)
  })

  it("prepares, signs and starts the gmail-read target, then sends the browser to Google", async () => {
    const gate = stubGate([gmail], {
      ...settings([gmail], true),
      ...readRoutes(true),
    })
    await render("gmail")
    await click(row(READ), "Reconnect")
    await sign()
    expect(
      gate.calls
        .filter((c) => c.path.startsWith("/admin/connectors/google"))
        .map((c) => c.body)
    ).toEqual([
      { target: "gmail-read" },
      {
        target: "gmail-read",
        approval: {
          id: "control-1",
          nonce: "N".repeat(43),
          assertion: FAKE_ASSERTION,
        },
      },
    ])
    expect(navigate).toHaveBeenCalledWith(GOOGLE_URL)
  })

  it("asks for the read client's secret when the vault has none and clears it after", async () => {
    const gate = stubGate([gmail], {
      ...settings([gmail], true),
      ...readRoutes(false),
    })
    await render("gmail")
    await click(row(READ), "Reconnect")
    await waitFor(
      () => panel().textContent?.includes("Google client secret") === true
    )
    const field = input(panel(), "Google client secret")
    field.value = SECRET
    await submit(panel())
    await sign()
    const start = gate.calls.find(
      (c) => c.path === "/admin/connectors/google/start"
    )
    expect(start?.body).toMatchObject({
      target: "gmail-read",
      clientSecret: SECRET,
    })
    expect(field.value).toBe("")
  })

  it("does not navigate when the gate refuses the read client's signature", async () => {
    stubGate([gmail], {
      ...settings([gmail], true),
      ...readRoutes(true),
      "POST /admin/connectors/google/start": () =>
        json(403, { code: "verification_failed", message: "x" }),
    })
    await render("gmail")
    await click(row(READ), "Reconnect")
    await sign()
    await waitFor(() => alertText() !== undefined)
    expect(alertText()).toBe(
      "Could not connect Gmail (read only): your passkey was not accepted."
    )
    expect(navigate).not.toHaveBeenCalled()
  })

  it("does not start when the gate prepares a different client than asked", async () => {
    const gate = stubGate([gmail], {
      ...settings([gmail], true),
      "POST /admin/connectors/google/prepare": () =>
        json(200, {
          approval: googlePrepared("gmail", "gmail", "write"),
          clientSecretStored: true,
        }),
    })
    await render("gmail")
    await click(row(READ), "Reconnect")
    await waitFor(() => alertText() !== undefined)
    expect(gate.calls.some((c) => c.path.endsWith("/start"))).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it("names each Gmail client by its own grant", async () => {
    stubGate([], {
      "GET /connector-settings": () =>
        json(200, {
          connectors: [{ ...gmail, credentialStored: true }],
          googleTargets: {
            gmail: { clientIdConfigured: true, credentialStored: false },
            "gmail-read": { clientIdConfigured: true, credentialStored: true },
            drive: { clientIdConfigured: true, credentialStored: false },
          },
        }),
    })
    await render("gmail")
    expect(button(row("Gmail is working"), "Connect")).toBeTruthy()
    expect(button(row(READ), "Reconnect")).toBeTruthy()
  })
})

describe("before Google has a client", () => {
  const REDIRECT_URI =
    "https://host.example.invalid:8443/api/gate/connect/google/callback"
  const unconfigured = (redirect: Record<string, string>) => ({
    "GET /connector-settings": () =>
      json(200, {
        connectors: [],
        ...redirect,
        googleTargets: {
          gmail: { clientIdConfigured: false },
          "gmail-read": { clientIdConfigured: false },
          drive: { clientIdConfigured: false },
        },
      }),
  })
  const links = () => [...panel().querySelectorAll("a")].map((a) => a.href)

  it("lists the steps, with the address to copy, in place of Connect", async () => {
    stubGate([], unconfigured({ googleRedirectUri: REDIRECT_URI }))
    await render("gmail")
    expect(() => button(panel(), "Connect")).toThrow()
    expect(links()).toEqual([
      "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
      "https://console.cloud.google.com/apis/credentials/consent",
      "https://console.cloud.google.com/apis/credentials",
    ])
    expect(panel().textContent).toContain("EIDO_GOOGLE_CLIENT_ID")
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    await click(panel(), "Copy")
    expect(writeText).toHaveBeenCalledWith(REDIRECT_URI)
    expect(button(panel(), "Copied")).toBeTruthy()
  })

  it("names Drive's own API, and shows no address while the gate has none", async () => {
    stubGate([], unconfigured({}))
    await render("drive")
    expect(links()[0]).toBe(
      "https://console.cloud.google.com/apis/library/drive.googleapis.com"
    )
    expect(() => button(panel(), "Copy")).toThrow()
  })
})

const passwords = () =>
  panel().querySelectorAll('input[type="password"]').length

describe("a stored credential (#1393)", () => {
  it.each([
    ["proton-mail", "Replace password or pin", protonWithPassword],
    ["simplefin", "Replace setup token", simplefin],
  ])(
    "%s keeps its field away until %s, and Cancel hides it again",
    async (id, replace, connector) => {
      stubGate([connector])
      await render(id)
      expect(panel().textContent).toContain("is working")
      expect(passwords()).toBe(0)
      await click(panel(), replace)
      expect(passwords()).toBe(1)
      expect(panel().textContent).toContain(
        "This replaces the stored credential."
      )
      await click(panel(), "Cancel")
      expect(passwords()).toBe(0)
      expect(button(panel(), replace)).toBeTruthy()
    }
  )

  it("keeps the field away while its reads fail", async () => {
    stubGate([simplefinDegraded])
    await render("simplefin")
    expect(panel().textContent).toContain("Bank is paused")
    expect(passwords()).toBe(0)
  })

  it("asks for a new one where the old one was refused", async () => {
    const refused = { enabled: false, lastError: "auth_failed" }
    stubGate([
      { ...simplefin, ...refused },
      { ...protonWithPassword, ...refused },
    ])
    await render("simplefin")
    await click(panel(), "New token")
    expect(input(panel(), "Setup token")).toBeTruthy()
    await click(container, "Proton Mail Stopped")
    await click(panel(), "Enter password")
    expect(input(panel(), "Bridge password")).toBeTruthy()
  })

  it("reads Not connected when the vault holds none, whatever the row says", async () => {
    stubGate([protonRemoved])
    await render("proton-mail")
    expect(panel().textContent).toContain("Proton Mail is not connected")
    expect(() => button(panel(), "Remove")).toThrow()
    await click(panel(), "Connect")
    expect(panel().textContent).not.toContain("This replaces")
  })
})

describe("re-pin", () => {
  it("offers the review, not the token field, on a connector waiting for one", async () => {
    stubGate([simplefinDrifted])
    await render("simplefin")
    expect(panel().textContent).toContain("Bank stopped")
    expect(panel().textContent).toContain("simplefin.listAccounts")
    expect(button(panel(), "Approve with passkey")).toBeTruthy()
    expect(passwords()).toBe(0)
  })

  it("reads the list again after the re-pin, so the connection works", async () => {
    repin.mockResolvedValueOnce({ ok: true })
    let pinned = false
    stubGate([], {
      "GET /connector-settings": () => {
        const connectors = [pinned ? simplefin : simplefinDrifted]
        pinned = true
        return json(200, { connectors })
      },
    })
    await render("simplefin")
    await click(panel(), "Approve with passkey")
    await settle()
    expect(repin).toHaveBeenCalledWith("simplefin", simplefinDrifted.update)
    expect(panel().textContent).toContain("Bank is working")
    expect(() => button(panel(), "Approve with passkey")).toThrow()
  })

  it("offers Proton Calendar's re-pin with Proton Mail", async () => {
    stubGate([
      protonWithPassword,
      { ...simplefinDrifted, name: "proton-calendar" },
    ])
    await render("proton-calendar")
    expect(
      panel().querySelector('[aria-label="What changed, Proton Calendar"]')
    ).not.toBeNull()
  })

  it("hides Connect on a drifted Things, which the gate would refuse", async () => {
    stubGate([
      {
        ...things,
        enabled: false,
        drift: { added: ["x.y"], removed: [] },
        update: { manifestHash: "e".repeat(64), added: ["x.y"], removed: [] },
      },
    ])
    await render("things")
    expect(button(panel(), "Approve with passkey")).toBeTruthy()
    for (const name of ["Connect", "Reconnect", "Retry"])
      expect(() => button(panel(), name)).toThrow()
  })
})

describe("Proton Bridge", () => {
  const routes = {
    "POST /admin/secrets/bridge/prepare": () => json(200, bridgePrepared(PIN)),
    "POST /admin/secrets/bridge": () => json(201, sealedHealth),
  }

  it("seals the password under the pin, clears the field and reads the list again", async () => {
    let sealed = false
    const gate = stubGate([], {
      ...routes,
      "GET /connector-settings": () =>
        json(200, {
          connectors: [sealed ? protonWithPassword : protonRemoved],
        }),
      "POST /admin/secrets/bridge": () => {
        sealed = true
        return json(201, sealedHealth)
      },
    })
    await render("proton-mail")
    await click(panel(), "Connect")
    const password = input(panel(), "Bridge password")
    typeInto(input(panel(), "Certificate pin (SHA-256)"), PIN)
    password.value = SECRET
    await click(panel(), "Save and connect")
    await waitFor(() => prompting() === true)
    expect(document.body.textContent).toContain("ab12 ab12")
    expect(document.body.textContent).not.toContain(SECRET)
    await sign()
    const sent = gate.calls.find((c) => c.path === "/admin/secrets/bridge")
    expect(sent?.body).toMatchObject({
      certificateSha256: PIN,
      password: SECRET,
    })
    expect(password.value).toBe("")
    expect(document.body.innerHTML).not.toContain(SECRET)
    expect(panel().querySelectorAll("input")).toHaveLength(0)
    expect(panel().querySelector('[role="status"]')?.textContent).toBe(
      "Saved on your Mac."
    )
    expect(countOf(gate, "/connector-settings")).toBe(2)
    expect(panel().textContent).toContain("Proton Mail is working")
  })

  it("refuses a pin that is not 64 hex characters without calling the gate", async () => {
    const gate = stubGate([], routes)
    await render("proton-mail")
    await click(panel(), "Connect")
    input(panel(), "Bridge password").value = SECRET
    await submit(panel())
    expect(alertText()).toBe(
      "The certificate pin must be 64 hex characters (SHA-256)."
    )
    expect(gate.calls.some((c) => c.method === "POST")).toBe(false)
    expect(input(panel(), "Bridge password").value).toBe(SECRET)
  })

  it("Change pin never signs a ceremony the gate prepared for something else", async () => {
    const gate = stubGate([], {
      "POST /admin/secrets/bridge-pin/prepare": () =>
        json(200, {
          ...bridgePrepared(PIN),
          target: "connector_pin:proton-mail",
        }),
    })
    await render("proton-mail")
    await click(panel(), "Connect")
    typeInto(input(panel(), "Certificate pin (SHA-256)"), PIN)
    await click(panel(), "Change pin")
    await waitFor(() => alertText() !== undefined)
    expect(alertText()).toBe(
      "Not saved: eido prepared another change, so nothing was signed. The field is cleared; type it again."
    )
    expect(gate.calls.some((c) => c.path === "/admin/secrets/bridge-pin")).toBe(
      false
    )
  })

  it("is removed as one, with its own words", async () => {
    const gate = stubGate([protonWithPassword], {
      "POST /admin/connectors/proton-mail/remove": () =>
        json(200, { connector: "proton-mail" }),
    })
    await render("proton-mail")
    await click(panel(), "Remove")
    expect(document.body.textContent).toContain(
      "DeletedThe Bridge password in the vault"
    )
    await click(document.body, "Remove Proton Mail")
    await settle()
    expect(countOf(gate, "/admin/connectors/proton-mail/remove")).toBe(1)
  })
})

describe("SimpleFIN", () => {
  it("seals the setup token through the signed route", async () => {
    const gate = stubGate([], {
      "POST /admin/secrets/simplefin/prepare": () =>
        json(200, simplefinPrepared),
      "POST /admin/secrets/simplefin": () => json(201, sealedHealth),
    })
    await render("simplefin")
    await click(panel(), "Connect")
    input(panel(), "Setup token").value = SECRET
    await submit(panel())
    await sign()
    const sent = gate.calls.find((c) => c.path === "/admin/secrets/simplefin")
    expect(sent?.body).toMatchObject({ setupToken: SECRET })
    expect(document.body.innerHTML).not.toContain(SECRET)
  })
})

describe("connections that take no credential", () => {
  const routes = (
    id: "things" | "apple-eventkit",
    answer: Record<string, unknown>
  ) => ({
    [`POST /admin/connectors/${id}/connect/prepare`]: () =>
      json(200, connectPrepared(id)),
    [`POST /admin/connectors/${id}/connect`]: () =>
      json(200, {
        connectors: [
          { name: id, health: "healthy", consecutiveFailures: 0, ...answer },
        ],
      }),
  })

  it("signs Connect, says it worked and reads the list again", async () => {
    let on = false
    const gate = stubGate([], {
      ...routes("things", {}),
      "GET /connector-settings": () => {
        const connectors = on ? [things] : []
        on = true
        return json(200, { connectors })
      },
    })
    await render("things")
    await click(panel(), "Connect")
    await sign()
    await waitFor(() => panel().textContent?.includes("connected.") === true)
    expect(panel().textContent).toContain("Things connected.")
    expect(countOf(gate, "/connector-settings")).toBe(2)
    expect(panel().textContent).toContain("Things is working")
    expect(button(panel(), "Reconnect")).toBeTruthy()
  })

  it("Cancel in the prompt sends nothing", async () => {
    const gate = stubGate([], routes("things", {}))
    await render("things")
    await click(panel(), "Connect")
    await waitFor(() => prompting() === true)
    await click(document.body, "Cancel")
    await settle()
    expect(gate.calls.some((c) => c.path.endsWith("/connect"))).toBe(false)
    expect(button(panel(), "Connect").disabled).toBe(false)
  })

  it("a check that fails says why, in plain words", async () => {
    const gate = stubGate([], {
      ...routes("apple-eventkit", { health: "open", lastError: "unavailable" }),
      "GET /setup": () =>
        json(
          200,
          setup({ problems: told(fact("apple.connection", "refused")) })
        ),
    })
    await render("apple-eventkit")
    await click(panel(), "Connect")
    await sign()
    await waitFor(() => alertText() !== undefined)
    expect(alertText()).toBe(
      "Apple Calendar did not pass its check. macOS does not let eido see Calendar and Reminders."
    )
    expect(countOf(gate, "/connector-settings")).toBe(2)
  })

  it("names the gate's reason when it cannot connect", async () => {
    const gate = stubGate([], {
      ...routes("things", {}),
      "POST /admin/connectors/things/connect": () =>
        json(403, {
          code: "forbidden",
          message: "things is disabled for manifest drift",
        }),
    })
    await render("things")
    await click(panel(), "Connect")
    await sign()
    await waitFor(() => alertText() !== undefined)
    expect(alertText()).toBe(
      "Could not connect Things: things is disabled for manifest drift."
    )
    expect(countOf(gate, "/connector-settings")).toBe(1)
  })

  it("offers Retry while it is paused and Reconnect once it stopped", async () => {
    stubGate([
      { ...things, health: "degraded", lastError: "unavailable" },
      {
        ...things,
        name: "apple-eventkit",
        enabled: false,
        lastError: "auth_failed",
      },
    ])
    await render("things")
    expect(button(panel(), "Retry")).toBeTruthy()
    await click(container, "Apple Calendar Stopped")
    expect(button(panel(), "Reconnect")).toBeTruthy()
  })
})

describe("back from Google", () => {
  it("says a sign-in worked, opens at it, and not again on a reload or a second card", async () => {
    window.history.replaceState(
      null,
      "",
      "/?open=connections&google=drive&connected=healthy"
    )
    stubGate([drive])
    const landed = { google: "drive", connected: "healthy" }
    const show = async (key: string) => {
      act(() => {
        root.render(
          <AdminProvider>
            <ConnectionsView key={key} params={landed} size="card" />
          </AdminProvider>
        )
      })
      await settle()
      await settle()
    }
    await show("first")
    expect(container.textContent).toContain("Google Drive connected.")
    expect(panel().getAttribute("aria-label")).toBe("Google Drive")
    expect(window.location.search).toBe("?open=connections")
    await show("second")
    expect(container.textContent).not.toContain("Google Drive connected.")
  })

  it("says a failed sign-in as an alert", async () => {
    stubGate([])
    await render("gmail", { error: "expired" })
    expect(alertText(container)).toBe(
      "The Google sign-in expired or was already used. Start it again."
    )
  })

  it("opens at Gmail for its read-only client", async () => {
    stubGate([])
    act(() => {
      root.render(
        <AdminProvider>
          <ConnectionsView
            params={{ google: "gmail-read", error: "denied" }}
            size="full"
          />
        </AdminProvider>
      )
    })
    await settle()
    await settle()
    expect(panel().getAttribute("aria-label")).toBe("Gmail")
    expect(alertText(container)).toBe(
      "Gmail (read only) was not connected. Google sign-in was denied."
    )
  })
})
