// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { followSignOut, performSignOut } from "@/lib/auth/sign-out"
import { clearUserCaches } from "@/lib/clear-user-caches"
import { readTextDraft, saveTextDraft } from "@/lib/text-draft"
import { TRANSACTIONS_CACHE_KEY } from "@/lib/transactions"

describe("performSignOut", () => {
  const originalLocation = window.location

  beforeEach(() => {
    // Mock window.location
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { href: "http://localhost:3000/today" },
    })
  })

  afterEach(() => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    })
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("calls POST /api/gate/auth/logout and returns to /unlock in passkey mode", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)

    await performSignOut()

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/gate/auth/logout",
      expect.objectContaining({ method: "POST", cache: "no-store" })
    )
    // The gate answers 415 to a POST that is not JSON, and the session would live on.
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(new Headers(init.headers).get("content-type")).toBe(
      "application/json"
    )
    expect(window.location.href).toBe("/unlock")
  })

  it("navigates to /unlock even if gate logout fetch throws an error", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network error"))
    vi.stubGlobal("fetch", fetchMock)

    await performSignOut()

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/gate/auth/logout",
      expect.objectContaining({ method: "POST", cache: "no-store" })
    )
    expect(window.location.href).toBe("/unlock")
  })

  it("navigates to /auth/logout when Auth0 is enabled", async () => {
    vi.stubEnv("NEXT_PUBLIC_AUTH0_ENABLED", "true")
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)

    await performSignOut()

    expect(window.location.href).toBe("/auth/logout")
  })

  it("clears the cached transactions even when the gate logout fails", async () => {
    window.localStorage.setItem(TRANSACTIONS_CACHE_KEY, "{}")
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))

    await performSignOut()

    expect(window.localStorage.getItem(TRANSACTIONS_CACHE_KEY)).toBeNull()
  })
})

describe("signing out in another tab", () => {
  const TYPED = "eido.ask.draft"
  const { pathname } = window.location
  let stop: () => void
  let location: { href: string; pathname: string }
  const at = (path: string) => {
    location = { href: "", pathname: path }
    vi.stubGlobal("location", location)
  }
  /** What the browser tells the other tabs of a change to localStorage. */
  const elsewhere = (key: string, newValue: string | null) =>
    window.dispatchEvent(new StorageEvent("storage", { key, newValue }))
  beforeEach(() => {
    saveTextDraft("ask", { text: "half a question", typed: true })
    stop = followSignOut()
  })
  afterEach(() => {
    stop()
    clearUserCaches()
    vi.unstubAllGlobals()
    expect(window.location.pathname).toBe(pathname)
  })

  /** The key one tab writes, as the others are told of it. */
  const written = async (): Promise<[string, string | null]> => {
    window.localStorage.clear()
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))
    await performSignOut()
    const key = Object.keys(window.localStorage)[0]
    if (key === undefined) throw new Error("The other tabs are not told")
    saveTextDraft("ask", { text: "half a question", typed: true })
    location.href = ""
    return [key, window.localStorage.getItem(key)]
  }

  it("leaves the chat with nothing typed kept", async () => {
    at("/")
    elsewhere(...(await written()))
    expect(window.sessionStorage.getItem(TYPED)).toBeNull()
    expect(location.href).toBe("/unlock")
  })

  it("forgets what waited at the unlock page, and leaves a page beside the chat open", async () => {
    at("/recover")
    elsewhere(...(await written()))
    expect(window.sessionStorage.getItem(TYPED)).toBeNull()
    expect(location.href).toBe("")
  })

  it("is not taken from any other change", () => {
    at("/")
    elsewhere("eido-not-paid", "[]")
    elsewhere("eido-signed-out", null)
    expect(readTextDraft("ask").text).toBe("half a question")
    expect(location.href).toBe("")
  })
})
