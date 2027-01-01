// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { CoreRoleRefresh } from "@/components/core-role-refresh"

let root: Root
const replace = vi.fn()

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubEnv("NEXT_PUBLIC_AUTH0_ENABLED", "false")
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json(
          { error: { code: "unauthenticated", message: "sign in again" } },
          { status: 401 }
        )
      )
    )
  )
  vi.spyOn(window.location, "replace").mockImplementation(replace)
  root = createRoot(document.createElement("div"))
  act(() => root.render(<CoreRoleRefresh />))
})

afterEach(() => {
  act(() => root.unmount())
  replace.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it("takes a page whose session ended to the unlock page, and back after it", async () => {
  window.history.replaceState(null, "", "/documents?q=tax")
  await window.fetch("/api/core/documents")
  expect(replace).toHaveBeenCalledExactlyOnceWith(
    "/unlock?next=%2Fdocuments%3Fq%3Dtax&expired=1"
  )
})

it("goes to the unlock page with Auth0 as well, once there is no role to renew", async () => {
  act(() => root.unmount())
  vi.stubEnv("NEXT_PUBLIC_AUTH0_ENABLED", "true")
  root = createRoot(document.createElement("div"))
  act(() => root.render(<CoreRoleRefresh />))
  window.history.replaceState(null, "", "/ledger")
  await window.fetch("/api/core/obligations")
  expect(replace).toHaveBeenCalledExactlyOnceWith(
    "/unlock?next=%2Fledger&expired=1"
  )
  window.history.replaceState(null, "", "/unlock?next=%2Fledger&expired=1")
  await window.fetch("/api/core/obligations")
  expect(replace).toHaveBeenCalledOnce()
})

it.each(["/unlock", "/enroll", "/recover"])(
  "stays on %s, where nobody is signed in yet",
  async (page) => {
    window.history.replaceState(null, "", page)
    await window.fetch("/api/core/profile")
    expect(replace).not.toHaveBeenCalled()
  }
)
