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
  it("is not found outside a development server", () => {
    vi.stubEnv("NODE_ENV", "production")
    expect(() => Page()).toThrow("NEXT_NOT_FOUND")
    expect(devPanelEnabled()).toBe(false)
  })

  it("renders the panel on a development server with no flag", () => {
    vi.stubEnv("NODE_ENV", "development")
    expect(Page().type).toBe(AdminDevView)
  })
})
