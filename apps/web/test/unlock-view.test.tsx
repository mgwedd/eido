// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/require-await -- fetch and navigator.credentials.get return promises, so their stubs are async functions with nothing to await */
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { UnlockView } from "@/components/unlock-view"
import { clearTextDrafts, readTextDraft, saveTextDraft } from "@/lib/text-draft"
import { keepAccessDraft, readAccessDraft } from "@/lib/access/kept-draft"
import { TRANSACTIONS_CACHE_KEY } from "@/lib/transactions"
import { ACCESS_HASH, accessRules } from "./fixtures/access"
import { IPHONE_UA, MAC_UA } from "./platform"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const replace = vi.fn()
const router = { replace } // stable, like the real router
vi.mock("next/navigation", () => ({ useRouter: () => router }))

class FakeAssertionResponse {
  authenticatorData = new Uint8Array([1]).buffer
  clientDataJSON = new Uint8Array([2]).buffer
  signature = new Uint8Array([3]).buffer
}
class FakeCredential {
  rawId = new Uint8Array([9]).buffer
  response: unknown = new FakeAssertionResponse()
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

const options = {
  challenge: "A".repeat(43),
  rpId: "eido.tail1234.ts.net",
  expiresAt: "2026-10-27T10:00:00.000Z",
}

let container: HTMLElement
let root: Root

function setup(opts: {
  hostname?: string
  userAgent?: string
  webauthn?: boolean
  status?: unknown
  get?: () => Promise<unknown>
  login?: () => Response
}) {
  vi.stubGlobal("location", {
    ...window.location,
    hostname: opts.hostname ?? "eido.tail1234.ts.net",
  })
  if (opts.webauthn !== false) {
    vi.stubGlobal("PublicKeyCredential", FakeCredential)
    vi.stubGlobal("AuthenticatorAssertionResponse", FakeAssertionResponse)
    vi.stubGlobal("navigator", {
      userAgent: opts.userAgent ?? "",
      maxTouchPoints: 0,
      credentials: {
        get: vi.fn(opts.get ?? (async () => new FakeCredential())),
      },
    })
  } else {
    vi.stubGlobal("PublicKeyCredential", undefined)
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/passkey/status"))
        return json(
          200,
          opts.status ?? {
            enrolled: true,
            revoked: false,
            sessionExpiresAt: null,
          }
        )
      if (url.endsWith("/auth/login/options")) return json(200, options)
      if (url.endsWith("/auth/login"))
        return (
          opts.login?.() ?? json(200, { expiresAt: "2026-10-27T22:00:00Z" })
        )
      throw new Error(`unexpected ${url}`)
    })
  )
}

async function render(next = "/queue", expired = false) {
  await act(async () => {
    root.render(<UnlockView next={next} expired={expired} />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function button(): HTMLButtonElement | null {
  return container.querySelector("button")
}

async function press() {
  await act(async () => {
    button()?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  replace.mockClear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe("UnlockView", () => {
  it("unlocks with the button and goes to the requested page", async () => {
    setup({})
    await render()
    expect(button()?.textContent).toContain("Unlock with passkey")
    expect(replace).not.toHaveBeenCalled()
    await press()
    expect(replace).toHaveBeenCalledWith("/queue")
  })

  it("names Face ID on an iPhone and Touch ID on a Mac", async () => {
    setup({ userAgent: IPHONE_UA })
    await render()
    expect(button()?.textContent).toContain("Unlock with Face ID")
    setup({ userAgent: MAC_UA })
    await render()
    expect(button()?.textContent).toContain("Unlock with Touch ID")
  })

  it("says the session expired and does not skip ahead on a stale live session", async () => {
    setup({
      status: {
        enrolled: true,
        revoked: false,
        sessionExpiresAt: "2026-10-27T22:00:00.000Z",
      },
    })
    await render("/queue", true)
    expect(replace).not.toHaveBeenCalled()
    expect(container.querySelector("[role=status]")?.textContent).toBe(
      "Your session expired. Unlock to continue."
    )
  })

  it("shows the host the passkey is used on", async () => {
    setup({})
    await render()
    expect(container.textContent).toContain("eido.tail1234.ts.net")
  })

  it("skips straight to the page when a session is already live", async () => {
    setup({
      status: {
        enrolled: true,
        revoked: false,
        sessionExpiresAt: "2026-10-27T22:00:00.000Z",
      },
    })
    await render("/")
    expect(replace).toHaveBeenCalledWith("/")
  })

  it("offers no unlock when this device has no passkey", async () => {
    setup({
      status: { enrolled: false, revoked: false, sessionExpiresAt: null },
    })
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This device has no passkey yet."
    )
    expect(button()).toBeNull()
  })

  it("links an enrolled device to recovery for a lost passkey", async () => {
    setup({})
    await render("/queue")
    const link = [...container.querySelectorAll("a")].find(
      (a) => a.textContent === "Lost your passkey?"
    )
    expect(link?.getAttribute("href")).toBe("/recover")
  })

  it("keeps the unlock button first and in place, from the check to the prompt", async () => {
    const shown = () =>
      [...container.querySelectorAll<HTMLElement>("button, a")].map((el) => [
        el.textContent,
        el.classList.contains("invisible"),
      ])
    setup({ get: () => new Promise(() => undefined) })
    act(() => root.render(<UnlockView next="/" />))
    expect(shown()).toEqual([
      ["Checking this device…", false],
      ["Lost your passkey?", true],
    ])
    await render()
    expect(shown()).toEqual([
      ["Unlock with passkey", false],
      ["Lost your passkey?", false],
    ])
    await press()
    expect(shown()).toEqual([
      ["Waiting for your passkey…", false],
      ["Lost your passkey?", true],
    ])
  })

  it("shows nothing spinning once the session has expired", async () => {
    setup({})
    act(() => root.render(<UnlockView next="/" expired />))
    expect(container.querySelector('[class*="animate-spin"]')).not.toBeNull()
    await render("/", true)
    expect(container.querySelector("[role=status]")?.textContent).toBe(
      "Your session expired. Unlock to continue."
    )
    expect(container.querySelector('[class*="animate-spin"]')).toBeNull()
  })

  it("names the Mac for a revoked passkey, with no link and no unlock", async () => {
    setup({
      status: { enrolled: false, revoked: true, sessionExpiresAt: null },
    })
    await render("/queue")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This passkey was revoked. Set up this device again from the Mac."
    )
    expect(container.querySelector("a")).toBeNull()
    expect(button()).toBeNull()
  })

  it("links the not-enrolled state to enrolment, keeping the page to return to", async () => {
    setup({
      status: { enrolled: false, revoked: false, sessionExpiresAt: null },
    })
    await render("/queue")
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "/enroll?next=%2Fqueue"
    )
  })

  it("stays locked and lets the user try again after the passkey prompt is cancelled", async () => {
    setup({
      get: async () => {
        throw new DOMException("cancelled", "NotAllowedError")
      },
    })
    await render()
    await press()
    expect(replace).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The passkey prompt was cancelled."
    )
    expect(button()?.disabled).toBe(false)
  })

  it("shows the gate's refusal and stays locked", async () => {
    setup({
      login: () =>
        json(401, { code: "verification_failed", message: "Passkey refused." }),
    })
    await render()
    await press()
    expect(replace).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Passkey refused."
    )
  })

  it("does not ask the gate anything from the wrong address", async () => {
    setup({ hostname: "192.168.1.5" })
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Open eido at its Tailscale address to unlock."
    )
    expect(button()).toBeNull()
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })

  it("explains a browser without passkeys", async () => {
    setup({ webauthn: false })
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This browser can't use passkeys."
    )
  })

  it("retries the check after the gate fails", async () => {
    setup({ status: { nope: 1 } })
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't check this device."
    )
    setup({})
    await press()
    expect(button()?.textContent).toContain("Unlock with passkey")
  })

  it("clears cached user data when the gate reports no live session", async () => {
    window.localStorage.setItem(TRANSACTIONS_CACHE_KEY, "{}")
    setup({})
    await render()
    expect(window.localStorage.getItem(TRANSACTIONS_CACHE_KEY)).toBeNull()
  })

  it.each([
    ["a session that ran out in this tab", true, {}, "Half a question"],
    ["any other sign-in", false, {}, ""],
    [
      "its own passkey was revoked, though others stand",
      true,
      { cookieKeyStands: false },
      "",
    ],
    ["a gate that does not say", true, { cookieKeyStands: undefined }, ""],
  ])(
    "after %s what was typed is kept or gone",
    async (_why, expired, over, left) => {
      window.localStorage.setItem(TRANSACTIONS_CACHE_KEY, "{}")
      saveTextDraft("ask", { text: "Half a question", typed: true })
      setup({
        status: {
          enrolled: true,
          revoked: false,
          sessionExpiresAt: null,
          cookieKeyStands: true,
          ...over,
        },
      })
      await render("/", expired)
      expect(readTextDraft("ask").text).toBe(left)
      expect(window.localStorage.getItem(TRANSACTIONS_CACHE_KEY)).toBeNull()
      clearTextDrafts()
    }
  )

  it.each([
    [
      "ran out",
      { enrolled: true, revoked: false, cookieKeyStands: true },
      true,
    ],
    ["was revoked", { enrolled: false, revoked: true }, false],
    ["has no passkey any more", { enrolled: false, revoked: false }, false],
    [
      "had its own passkey revoked",
      { enrolled: true, revoked: false, cookieKeyStands: false },
      false,
    ],
  ])(
    "keeps unsaved access rules only for the way back: the session %s",
    async (_, status, kept) => {
      keepAccessDraft({ rules: accessRules(), replaces: ACCESS_HASH })
      setup({ status: { ...status, sessionExpiresAt: null } })
      await render("/?open=access", true)
      expect(readAccessDraft() !== undefined).toBe(kept)
      keepAccessDraft(undefined)
    }
  )

  it("keeps cached user data while the session is live and the user is sent on", async () => {
    window.localStorage.setItem(TRANSACTIONS_CACHE_KEY, "{}")
    setup({
      status: {
        enrolled: true,
        revoked: false,
        sessionExpiresAt: "2026-10-27T22:00:00Z",
      },
    })
    await render()
    expect(replace).toHaveBeenCalledWith("/queue")
    expect(window.localStorage.getItem(TRANSACTIONS_CACHE_KEY)).toBe("{}")
  })
})
