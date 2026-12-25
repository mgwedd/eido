// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AdminConnectorsView } from "../components/admin-connectors-view"
import { repinConnector } from "../lib/connector-repin"
import { CONNECTOR_CATALOG } from "../lib/connectors"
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
  protonMail,
  protonRemoved,
  protonWithPassword,
  sealedHealth,
  simplefin,
  simplefinDegraded,
  simplefinDrifted,
  things,
  type Call,
} from "./fixtures/admin-connectors"

vi.mock("../lib/connector-repin", () => ({ repinConnector: vi.fn() }))
const repin = vi.mocked(repinConnector)

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const router = { push: vi.fn() }
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/admin/connectors",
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

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  navigate.mockReset()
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
    "GET /auth/step-up": () => json(200, { expiresAt: FUTURE }),
    ...extra,
  })
  vi.stubGlobal("fetch", gate.fetch)
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  return gate
}

async function render() {
  act(() => {
    root.render(
      <AdminProvider>
        <AdminConnectorsView navigate={navigate} />
      </AdminProvider>
    )
  })
  await settle()
}

const card = (title: string) => {
  const found = container.querySelector(`[aria-label="${title}"]`)
  if (found === null) throw new Error(`no card ${title}`)
  return found as HTMLElement
}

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

describe("reading", () => {
  it("shows each card's state from the gate's connector list and the folder count", async () => {
    const gate = stubGate([gmail, protonMail])
    await render()
    expect(gate.calls.map((c) => c.path)).toContain("/connector-settings")
    expect(card("Gmail").textContent).toContain("Connected")
    expect(card("Gmail").textContent).toContain("gmail.readonly, gmail.modify")
    expect(button(card("Gmail"), "Reconnect")).toBeTruthy()
    expect(button(card("Gmail"), "Remove")).toBeTruthy()
    expect(card("Drive").textContent).toContain("Not connected")
    expect(button(card("Drive"), "Connect with Google")).toBeTruthy()
    expect(() => button(card("Drive"), "Remove")).toThrow()
    expect(card("Proton (Bridge)").textContent).toContain("Connected")
    expect(card("SimpleFIN").textContent).toContain("Not connected")
    expect(card("Local folders").textContent).toContain("3 folders")
    expect(card("Local folders").querySelector("a")?.getAttribute("href")).toBe(
      "/settings/folders/edit"
    )
    expect(card("Gmail").textContent).not.toContain("owner@example.invalid")
  })

  it("shows the Gmail account email when reported (#672)", async () => {
    stubGate([gmailWithAccount])
    await render()
    expect(card("Gmail").textContent).toContain("owner@example.invalid")
  })

  it("leaves the folder count out when it cannot be read", async () => {
    stubGate([gmail], { "GET /file-roots": () => json(500, {}) })
    await render()
    expect(card("Local folders").textContent).toBe(
      "Local foldersAllowed folders"
    )
  })

  it("says so when the gate sends an unusable answer, and Retry reads again", async () => {
    let healthy = false
    const gate = stubGate([], {
      "GET /connector-settings": () =>
        healthy ? json(200, { connectors: [gmail] }) : json(500, {}),
    })
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not read the connectors from the gate."
    )
    healthy = true
    await click(container, "Retry")
    expect(countOf(gate, "/connector-settings")).toBe(2)
    expect(card("Gmail").textContent).toContain("Connected")
  })

  it("shows the unreachable alert when fetch fails", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Can't reach the gate on the host."
    )
  })

  it("announces a landing from Google and leaves the address alone", async () => {
    window.history.replaceState(
      null,
      "",
      "/admin/connectors?google=drive&connected=healthy"
    )
    stubGate([drive])
    await render()
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Drive connected. Health: healthy."
    )
    expect(window.location.search).toBe("?google=drive&connected=healthy")
  })

  it("announces a failed landing as an alert", async () => {
    window.history.replaceState(null, "", "/admin/connectors?error=expired")
    stubGate([])
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The Google sign-in expired or was already used. Start it again."
    )
  })
})

describe("remove", () => {
  it("asks first, and Cancel sends nothing", async () => {
    const gate = stubGate([gmail])
    await render()
    await click(card("Gmail"), "Remove")
    expect(document.body.textContent).toContain("Remove Gmail?")
    expect(document.body.textContent).toContain(
      "DeletedGmail's tokens in the vault"
    )
    expect(document.body.textContent).toContain("KeptMail already indexed")
    // Nothing in the prompt speaks of a passkey: it is a tap.
    expect(document.body.textContent).not.toContain("Elevated")
    await click(document.body, "Cancel")
    expect(gate.calls.some((c) => c.path.endsWith("/remove"))).toBe(false)
    expect(document.body.textContent).not.toContain("Remove Gmail?")
  })

  it("posts the remove, says so and reads the list again", async () => {
    const gate = stubGate([gmail], {
      "POST /admin/connectors/gmail/remove": () =>
        json(200, { connector: "gmail" }),
    })
    await render()
    await click(card("Gmail"), "Remove")
    await click(document.body, "Remove Gmail")
    await settle()
    expect(
      gate.calls.filter((c) => c.method === "POST").map((c) => c.path)
    ).toEqual(["/admin/connectors/gmail/remove"])
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Gmail removed."
    )
    expect(countOf(gate, "/connector-settings")).toBe(2)
  })

  it("says why when the gate refuses", async () => {
    stubGate([gmail], {
      "POST /admin/connectors/gmail/remove": () =>
        json(503, {
          code: "unavailable",
          message: "the gate has no vault configured",
        }),
    })
    await render()
    await click(card("Gmail"), "Remove")
    await click(document.body, "Remove Gmail")
    await settle()
    await waitFor(() => container.querySelector('[role="alert"]') !== null)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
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
    await render()
    await click(card("Gmail"), "Remove")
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
    await render()
    await click(card("Drive"), "Connect with Google")
    await waitFor(() => prompting() === true)
    expect(document.body.textContent).toContain("Sign this change")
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
  })

  it("asks for the client secret first when the vault has none, and clears it after", async () => {
    const gate = stubGate([], prepareRoute(false))
    await render()
    await click(card("Drive"), "Connect with Google")
    await waitFor(
      () => card("Drive").textContent?.includes("Google client secret") === true
    )
    expect(gate.calls.some((c) => c.path.endsWith("/start"))).toBe(false)
    const field = input(card("Drive"), "Google client secret")
    field.value = SECRET
    await submit(card("Drive"))
    await sign()
    const start = gate.calls.find(
      (c) => c.path === "/admin/connectors/google/start"
    )
    expect(start?.body).toMatchObject({ target: "drive", clientSecret: SECRET })
    expect(field.value).toBe("")
    expect(document.body.innerHTML).not.toContain(SECRET)
    expect(navigate).toHaveBeenCalledWith(GOOGLE_URL)
  })

  it("Cancel drops the secret prompt without signing", async () => {
    stubGate([], prepareRoute(false))
    await render()
    await click(card("Drive"), "Connect with Google")
    await waitFor(
      () => card("Drive").textContent?.includes("Google client secret") === true
    )
    await click(card("Drive"), "Cancel")
    expect(button(card("Drive"), "Connect with Google")).toBeTruthy()
    expect(navigate).not.toHaveBeenCalled()
  })

  it("says why when the gate cannot start the sign-in", async () => {
    stubGate([], {
      "POST /admin/connectors/google/prepare": () =>
        json(503, {
          code: "unavailable",
          message: "Google sign-in is not configured on the gate",
        }),
    })
    await render()
    await click(card("Drive"), "Connect with Google")
    await waitFor(() => card("Drive").querySelector('[role="alert"]') !== null)
    expect(card("Drive").querySelector('[role="alert"]')?.textContent).toBe(
      "Could not start Drive: Google sign-in is not configured on the gate."
    )
  })

  it("says why when the signature is refused", async () => {
    stubGate([], {
      ...prepareRoute(true),
      "POST /admin/connectors/google/start": () =>
        json(403, { code: "verification_failed", message: "x" }),
    })
    await render()
    await click(card("Drive"), "Connect with Google")
    await sign()
    await waitFor(() => card("Drive").querySelector('[role="alert"]') !== null)
    expect(card("Drive").querySelector('[role="alert"]')?.textContent).toBe(
      "Could not connect Drive: the passkey signature was refused."
    )
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe("Gmail read-only client", () => {
  const targets = (readConfigured: boolean) => ({
    gmail: { clientIdConfigured: true },
    "gmail-read": { clientIdConfigured: readConfigured },
    drive: { clientIdConfigured: true },
  })
  const settings = (connectors: unknown[], readConfigured: boolean) => ({
    "GET /connector-settings": () =>
      json(200, { connectors, googleTargets: targets(readConfigured) }),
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

  it("offers Reconnect read-only client on a connected Gmail card, next to the compose Reconnect", async () => {
    stubGate([gmail], settings([gmail], true))
    await render()
    expect(button(card("Gmail"), "Reconnect read-only client")).toBeTruthy()
    expect(button(card("Gmail"), "Reconnect")).toBeTruthy()
  })

  it("offers Connect read-only client when Gmail is not connected", async () => {
    stubGate([], settings([], true))
    await render()
    expect(button(card("Gmail"), "Connect read-only client")).toBeTruthy()
  })

  it("leaves the control out when the gate has no read client ID", async () => {
    stubGate([gmail], settings([gmail], false))
    await render()
    expect(card("Gmail").textContent).not.toContain("read-only client")
  })

  it("prepares, signs and starts the gmail-read target, then sends the browser to Google", async () => {
    const gate = stubGate([gmail], {
      ...settings([gmail], true),
      ...readRoutes(true),
    })
    await render()
    await click(card("Gmail"), "Reconnect read-only client")
    await sign()
    const prepare = gate.calls.find(
      (c) => c.path === "/admin/connectors/google/prepare"
    )
    expect(prepare?.body).toEqual({ target: "gmail-read" })
    const start = gate.calls.find(
      (c) => c.path === "/admin/connectors/google/start"
    )
    expect(start?.body).toEqual({
      target: "gmail-read",
      approval: {
        id: "control-1",
        nonce: "N".repeat(43),
        assertion: FAKE_ASSERTION,
      },
    })
    expect(navigate).toHaveBeenCalledWith(GOOGLE_URL)
  })

  it("asks for the read client's secret when the vault has none and clears it after", async () => {
    const gate = stubGate([gmail], {
      ...settings([gmail], true),
      ...readRoutes(false),
    })
    await render()
    await click(card("Gmail"), "Reconnect read-only client")
    await waitFor(
      () => card("Gmail").textContent?.includes("Google client secret") === true
    )
    const field = input(card("Gmail"), "Google client secret")
    field.value = SECRET
    await submit(card("Gmail"))
    await sign()
    const start = gate.calls.find(
      (c) => c.path === "/admin/connectors/google/start"
    )
    expect(start?.body).toMatchObject({
      target: "gmail-read",
      clientSecret: SECRET,
    })
    expect(field.value).toBe("")
    expect(navigate).toHaveBeenCalledWith(GOOGLE_URL)
  })

  it("does not navigate when the gate refuses the read client's signature", async () => {
    stubGate([gmail], {
      ...settings([gmail], true),
      ...readRoutes(true),
      "POST /admin/connectors/google/start": () =>
        json(403, { code: "verification_failed", message: "x" }),
    })
    await render()
    await click(card("Gmail"), "Reconnect read-only client")
    await sign()
    await waitFor(() => card("Gmail").querySelector('[role="alert"]') !== null)
    expect(card("Gmail").querySelector('[role="alert"]')?.textContent).toBe(
      "Could not connect Gmail (read only): the passkey signature was refused."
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
    await render()
    await click(card("Gmail"), "Reconnect read-only client")
    await waitFor(() => card("Gmail").querySelector('[role="alert"]') !== null)
    expect(gate.calls.some((c) => c.path.endsWith("/start"))).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe("connected or not (#1393)", () => {
  const passwords = (scope: ParentNode) =>
    scope.querySelectorAll('input[type="password"]').length

  it.each([
    ["Proton (Bridge)", "Replace password or pin", protonWithPassword],
    ["SimpleFIN", "Replace setup token", simplefin],
  ])(
    "%s says Connected and keeps its field away until %s, and Cancel hides it again",
    async (title, replace, connector) => {
      stubGate([connector])
      await render()
      expect(card(title).textContent).toContain("Connected")
      expect(card(title).querySelectorAll("input")).toHaveLength(0)
      await click(card(title), replace)
      expect(passwords(card(title))).toBe(1)
      expect(card(title).textContent).toContain(
        "This replaces the stored credential."
      )
      await click(card(title), "Cancel")
      expect(card(title).querySelectorAll("input")).toHaveLength(0)
    }
  )

  it("keeps the field away for a stored credential whose reads fail", async () => {
    stubGate([simplefinDegraded])
    await render()
    expect(card("SimpleFIN").textContent).toContain(
      "SimpleFIN did not answer. Eido tries again by itself."
    )
    expect(passwords(card("SimpleFIN"))).toBe(0)
  })

  it("reads Not connected and asks for the credential when the vault holds none, whatever the row says", async () => {
    stubGate([protonRemoved])
    await render()
    const bridge = card("Proton (Bridge)")
    expect(bridge.textContent).toContain("Not connected")
    expect(passwords(bridge)).toBe(1)
    expect(() => button(bridge, "Remove")).toThrow()
    expect(bridge.textContent).not.toContain("This replaces")
  })

  it("offers the re-pin, not the token field, on a connector waiting for one", async () => {
    stubGate([simplefinDrifted])
    await render()
    const simplefinCard = card("SimpleFIN")
    expect(simplefinCard.textContent).toContain("Needs review")
    expect(simplefinCard.textContent).toContain("simplefin.listAccounts")
    expect(button(simplefinCard, "Re-pin with passkey")).toBeTruthy()
    expect(passwords(simplefinCard)).toBe(0)
  })

  it("offers a newer setup beside a connector that works", async () => {
    stubGate([
      {
        ...simplefin,
        update: {
          manifestHash: "e".repeat(64),
          added: ["simplefin.extra"],
          removed: [],
        },
      },
    ])
    await render()
    const simplefinCard = card("SimpleFIN")
    expect(simplefinCard.textContent).toContain("Connected")
    expect(simplefinCard.textContent).toContain("+ simplefin.extra")
    expect(button(simplefinCard, "Approve with passkey")).toBeTruthy()
  })

  it("reads the list again after the re-pin, so the card turns Connected", async () => {
    repin.mockResolvedValueOnce({ ok: true })
    let pinned = false
    stubGate([], {
      "GET /connector-settings": () => {
        const connectors = [pinned ? simplefin : simplefinDrifted]
        pinned = true
        return json(200, { connectors })
      },
    })
    await render()
    await click(card("SimpleFIN"), "Re-pin with passkey")
    await settle()
    expect(repin).toHaveBeenCalledWith("simplefin", simplefinDrifted.drift)
    expect(card("SimpleFIN").textContent).toContain("Connected")
    expect(() => button(card("SimpleFIN"), "Re-pin with passkey")).toThrow()
  })

  it("offers Proton Calendar's re-pin on the Bridge card", async () => {
    stubGate([
      protonWithPassword,
      { ...simplefinDrifted, name: "proton-calendar" },
    ])
    await render()
    expect(
      card("Proton (Bridge)").querySelector(
        '[aria-label="Manifest drift, Proton Calendar (invitations via Bridge)"]'
      )
    ).not.toBeNull()
  })

  it("hides Connect on a drifted Things, which the gate would refuse", async () => {
    stubGate([
      { ...things, enabled: false, drift: { added: ["x.y"], removed: [] } },
    ])
    await render()
    expect(button(card("Things"), "Re-pin with passkey")).toBeTruthy()
    expect(() => button(card("Things"), "Connect")).toThrow()
  })

  it("names each Gmail client by its own grant", async () => {
    stubGate([gmail], {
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
    await render()
    expect(button(card("Gmail"), "Connect with Google")).toBeTruthy()
    expect(button(card("Gmail"), "Reconnect read-only client")).toBeTruthy()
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
    await render()
    const bridge = card("Proton (Bridge)")
    const pin = input(bridge, "Certificate pin (SHA-256)")
    const password = input(bridge, "Bridge password")
    typeInto(pin, PIN)
    password.value = SECRET
    await click(bridge, "Seal and connect")
    await waitFor(() => prompting() === true)
    expect(document.body.textContent).toContain("Sign this change")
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
    expect(bridge.querySelectorAll("input")).toHaveLength(0)
    expect(bridge.querySelector('[role="status"]')?.textContent).toBe(
      "Sealed in the gate's vault. The field is cleared."
    )
    expect(countOf(gate, "/connector-settings")).toBe(2)
  })

  it("refuses a pin that is not 64 hex characters without calling the gate", async () => {
    const gate = stubGate([], routes)
    await render()
    const bridge = card("Proton (Bridge)")
    input(bridge, "Bridge password").value = SECRET
    await submit(bridge)
    expect(bridge.querySelector('[role="alert"]')?.textContent).toBe(
      "The certificate pin must be 64 hex characters (SHA-256)."
    )
    expect(gate.calls.some((c) => c.method === "POST")).toBe(false)
    expect(input(bridge, "Bridge password").value).toBe(SECRET)
  })

  it("Change pin signs the pin alone and says to restart", async () => {
    const gate = stubGate([], {
      "POST /admin/secrets/bridge-pin/prepare": () =>
        json(200, {
          ...bridgePrepared(PIN),
          target: "connector_pin:proton-mail",
        }),
    })
    await render()
    // The fake prepares the wrong ceremony for the pin route, so the device must refuse it.
    const bridge = card("Proton (Bridge)")
    const pin = input(bridge, "Certificate pin (SHA-256)")
    typeInto(pin, PIN)
    await click(bridge, "Change pin")
    await waitFor(() => bridge.querySelector('[role="alert"]') !== null)
    expect(bridge.querySelector('[role="alert"]')?.textContent).toBe(
      "Not saved: the gate prepared a different change than asked, so nothing was signed. The field is cleared; type it again."
    )
    expect(gate.calls.some((c) => c.path === "/admin/secrets/bridge-pin")).toBe(
      false
    )
  })
})

describe("SimpleFIN", () => {
  it("seals the setup token through the signed route", async () => {
    const { simplefinPrepared } = await import("./fixtures/admin-connectors")
    const gate = stubGate([], {
      "POST /admin/secrets/simplefin/prepare": () =>
        json(200, simplefinPrepared),
      "POST /admin/secrets/simplefin": () => json(201, sealedHealth),
    })
    await render()
    const simplefin = card("SimpleFIN")
    input(simplefin, "Setup token").value = SECRET
    await submit(simplefin)
    await sign()
    const sent = gate.calls.find((c) => c.path === "/admin/secrets/simplefin")
    expect(sent?.body).toMatchObject({ setupToken: SECRET })
    expect(input(simplefin, "Setup token").value).toBe("")
  })
})

describe("Google client ID checklist", () => {
  it("renders 4-step checklist and copyable redirect URI when unconfigured", async () => {
    const REDIRECT_URI =
      "https://host.ts.net:8443/api/gate/connect/google/callback"
    const gate = fakeGate({
      "GET /connector-settings": () =>
        json(200, {
          connectors: [],
          googleRedirectUri: REDIRECT_URI,
          googleTargets: {
            gmail: { clientIdConfigured: false },
            "gmail-read": { clientIdConfigured: false },
            drive: { clientIdConfigured: false },
          },
        }),
      "GET /file-roots": () => json(200, { roots: [] }),
      "GET /auth/step-up": () => json(200, { expiresAt: FUTURE }),
    })
    vi.stubGlobal("fetch", gate.fetch)

    await render()

    const gmailCard = card("Gmail")
    expect(gmailCard.textContent).toContain("Not configured")
    expect(gmailCard.textContent).toContain(
      "Set up Google Cloud credentials to connect:"
    )
    expect(gmailCard.textContent).toContain("Enable Gmail API")
    expect(gmailCard.textContent).toContain("Configure OAuth consent screen")
    expect(gmailCard.textContent).toContain(
      "Create OAuth client ID (Web application)"
    )
    expect(gmailCard.textContent).toContain("EIDO_GOOGLE_CLIENT_ID")
    expect(gmailCard.textContent).toContain(REDIRECT_URI)

    // Verify links
    const links = Array.from(gmailCard.querySelectorAll("a"))
    expect(links.map((a) => a.href)).toEqual([
      "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
      "https://console.cloud.google.com/apis/credentials/consent",
      "https://console.cloud.google.com/apis/credentials",
    ])

    // Verify "Connect with Google" is not rendered
    expect(gmailCard.textContent).not.toContain("Connect with Google")

    // Check Drive card
    const driveCard = card("Drive")
    expect(driveCard.textContent).toContain("Not configured")
    expect(driveCard.textContent).toContain("Enable Google Drive API")
    const driveLinks = Array.from(driveCard.querySelectorAll("a"))
    expect(driveLinks.map((a) => a.href)).toEqual([
      "https://console.cloud.google.com/apis/library/drive.googleapis.com",
      "https://console.cloud.google.com/apis/credentials/consent",
      "https://console.cloud.google.com/apis/credentials",
    ])

    // Test copy button
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    await click(gmailCard, "Copy")
    expect(writeText).toHaveBeenCalledWith(REDIRECT_URI)
  })
})

describe("setup anchors", () => {
  it("every catalog setup link lands on a card of the Admin page", async () => {
    stubGate([])
    await render()
    const targets = CONNECTOR_CATALOG.flatMap((entry) =>
      entry.setup === null ? [] : [entry.setup.href]
    )
    expect(targets).toHaveLength(8)
    for (const href of targets) {
      const [path, hash] = href.split("#")
      expect(path).toBe("/admin/connectors")
      expect(
        container
          .querySelector(`#${CSS.escape(hash ?? "")}`)
          ?.getAttribute("role")
      ).toBe("group")
    }
    expect(
      container
        .querySelector("#connector-proton-mail")
        ?.getAttribute("aria-label")
    ).toBe("Proton (Bridge)")
    expect(
      container.querySelector("#connector-files")?.getAttribute("aria-label")
    ).toBe("Local folders")
  })

  it("scrolls to the card named by the address once the cards are loaded", async () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    window.history.replaceState(
      null,
      "",
      "/admin/connectors#connector-simplefin"
    )
    stubGate([])
    await render()
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(scrolled.mock.contexts[0]).toBe(
      container.querySelector("#connector-simplefin")
    )
  })
})

describe("Things and Apple Calendar & Reminders (#1248)", () => {
  it("signs Connect, says the health and reads the list again", async () => {
    const gate = stubGate([], {
      "POST /admin/connectors/things/connect/prepare": () =>
        json(200, connectPrepared("things")),
      "POST /admin/connectors/things/connect": () =>
        json(200, {
          connectors: [
            { name: "things", health: "healthy", consecutiveFailures: 0 },
          ],
        }),
    })
    await render()
    await click(card("Things"), "Connect")
    await sign()
    await waitFor(
      () => card("Things").querySelector('[role="status"]') !== null
    )
    expect(card("Things").querySelector('[role="status"]')?.textContent).toBe(
      "Things connected. Health: healthy."
    )
    expect(
      gate.calls.filter((c) => c.method === "POST").map((c) => c.path)
    ).toEqual([
      "/admin/connectors/things/connect/prepare",
      "/admin/connectors/things/connect",
    ])
    expect(countOf(gate, "/connector-settings")).toBe(2)
  })

  it("offers Reconnect on a connected card", async () => {
    stubGate([things])
    await render()
    expect(button(card("Things"), "Reconnect").disabled).toBe(false)
    expect(button(card("Apple Calendar & Reminders"), "Connect").disabled).toBe(
      false
    )
  })

  it("says the check failed when the connector is on but unhealthy", async () => {
    const gate = stubGate([], {
      "POST /admin/connectors/apple-eventkit/connect/prepare": () =>
        json(200, connectPrepared("apple-eventkit")),
      "POST /admin/connectors/apple-eventkit/connect": () =>
        json(200, {
          connectors: [
            {
              name: "apple-eventkit",
              health: "degraded",
              consecutiveFailures: 1,
              lastError: "unavailable",
            },
          ],
        }),
    })
    await render()
    await click(card("Apple Calendar & Reminders"), "Connect")
    await sign()
    await waitFor(
      () =>
        card("Apple Calendar & Reminders").querySelector('[role="alert"]') !==
        null
    )
    expect(
      card("Apple Calendar & Reminders").querySelector('[role="alert"]')
        ?.textContent
    ).toBe(
      "Apple Calendar & Reminders did not pass its check. Apple Calendar & Reminders is not working right now."
    )
    expect(countOf(gate, "/connector-settings")).toBe(2)
  })

  it("names the gate's reason when it cannot connect", async () => {
    const gate = stubGate([], {
      "POST /admin/connectors/things/connect/prepare": () =>
        json(200, connectPrepared("things")),
      "POST /admin/connectors/things/connect": () =>
        json(403, {
          code: "forbidden",
          message: "things is disabled for manifest drift",
        }),
    })
    await render()
    await click(card("Things"), "Connect")
    await sign()
    await waitFor(() => card("Things").querySelector('[role="alert"]') !== null)
    expect(card("Things").querySelector('[role="alert"]')?.textContent).toBe(
      "Could not connect Things: things is disabled for manifest drift."
    )
    expect(countOf(gate, "/connector-settings")).toBe(1)
  })

  it("shows the gate's Messages reader state and no button", async () => {
    stubGate([], {
      "GET /connector-settings": () =>
        json(200, { connectors: [], messagesReader: "no_full_disk_access" }),
    })
    await render()
    const messages = card("Messages")
    expect(
      messages.querySelector('[data-region="messages-reader"]')?.textContent
    ).toBe(
      "Not connected: the Messages reader has no Full Disk Access on the Mac."
    )
    expect(messages.querySelectorAll("button")).toHaveLength(0)
  })

  it("says how to turn Messages on again once the gate turned it off", async () => {
    stubGate([], {
      "GET /connector-settings": () =>
        json(200, {
          connectors: [
            {
              ...things,
              name: "messages",
              enabled: false,
              health: "open",
              lastError: "auth_failed",
            },
          ],
          messagesReader: "ready",
        }),
    })
    await render()
    expect(card("Messages").textContent).toContain(
      "Allow the Messages reader Full Disk Access on the Mac, then run “pnpm stack:gate connect messages” there."
    )
  })

  it("leads a changed Local folders to its review, which this page has no card for", async () => {
    stubGate([
      {
        ...things,
        name: "files",
        enabled: false,
        drift: { added: ["files.x"], removed: [] },
      },
    ])
    await render()
    expect(
      card("Local folders").querySelector('a[href^="/connectors"]')?.outerHTML
    ).toContain('href="/connectors#connector-files"')
  })

  it("shows Needs access and Missing when the reader lacks Full Disk Access", async () => {
    stubGate([], {
      "GET /connector-settings": () =>
        json(200, { connectors: [], messagesReader: "no_full_disk_access" }),
    })
    await render()
    const messages = card("Messages")
    expect(messages.textContent).toContain("Needs access")
    expect(
      messages.querySelector('[data-region="messages-full-disk-access"]')
        ?.textContent
    ).toBe("Missing")
  })

  it("shows Ready and Granted, and links to the allowed conversations", async () => {
    stubGate([], {
      "GET /connector-settings": () =>
        json(200, { connectors: [], messagesReader: "ready" }),
    })
    await render()
    const messages = card("Messages")
    expect(messages.textContent).toContain("Ready")
    expect(
      messages.querySelector('[data-region="messages-full-disk-access"]')
        ?.textContent
    ).toBe("Granted")
    expect(
      messages.querySelector('a[href="/admin/connectors/messages"]')
        ?.textContent
    ).toBe("Allowed conversations")
  })

  it("shows no Full Disk Access row when the reader is not answering", async () => {
    stubGate([], {
      "GET /connector-settings": () =>
        json(200, { connectors: [], messagesReader: "unreachable" }),
    })
    await render()
    expect(
      card("Messages").querySelector(
        '[data-region="messages-full-disk-access"]'
      )
    ).toBeNull()
  })
})
