import { afterEach, describe, expect, it, vi } from "vitest"

import Page from "@/app/(shell)/admin/dev/page"
import { AdminDevView } from "@/components/admin-dev-view"
import { devPanelEnabled } from "@/lib/dev-panel/enabled"

const notFound = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND")
  })
)
vi.mock("next/navigation", () => ({ notFound }))

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("admin dev page", () => {
  it("is not found unless the flag is set on a development server", () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("EIDO_DEV_PANEL", "")
    expect(() => Page()).toThrow("NEXT_NOT_FOUND")
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("EIDO_DEV_PANEL", "1")
    expect(() => Page()).toThrow("NEXT_NOT_FOUND")
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("EIDO_DEV_PANEL", "true")
    expect(devPanelEnabled()).toBe(false)
  })

  it("renders the panel when enabled", () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("EIDO_DEV_PANEL", "1")
    expect(Page().type).toBe(AdminDevView)
  })
})
