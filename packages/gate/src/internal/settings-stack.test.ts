import { describe, expect, it } from "vitest"
import { stackSettingsView } from "./settings-stack"

function shown(key: string, value: string): string | undefined {
  const row = stackSettingsView({
    sha256: null,
    settings: { [key]: value },
  }).settings.find((entry) => entry.key === key)
  return row?.value
}

describe("stackSettingsView", () => {
  it.each([
    ["EIDO_EDGE_PORT", "1", "1"],
    ["EIDO_EDGE_PORT", "65535", "65535"],
    ["EIDO_EDGE_PORT", "65536", undefined],
    ["EIDO_EDGE_PORT", "0", undefined],
    ["EIDO_EDGE_PORT", "08443", undefined],
    ["EIDO_EDGE_PORT", "80 ", undefined],
    ["EIDO_FILES_SYNC", "0", "0"],
    ["EIDO_FILES_SYNC", "1", "1"],
    ["EIDO_FILES_SYNC", "2", undefined],
    ["EIDO_FILES_SYNC", "true", undefined],
    ["EIDO_PUSH_WINDOW_MS", "60000", "60000"],
    ["EIDO_PUSH_WINDOW_MS", "0", undefined],
    ["EIDO_PUSH_WINDOW_MS", "1234567890", undefined],
    ["EIDO_SIMPLEFIN_SYNC_TIME", "6:05", "6:05"],
    ["EIDO_SIMPLEFIN_SYNC_TIME", "23:59", "23:59"],
    ["EIDO_SIMPLEFIN_SYNC_TIME", "24:00", undefined],
    ["EIDO_STACK_PLANE", "single", "single"],
    ["EIDO_STACK_PLANE", "split ", undefined],
    ["EIDO_APNS_ENVIRONMENT", "development", "development"],
    ["EIDO_APNS_ENVIRONMENT", "staging", undefined],
    ["EIDO_BRIDGE_TLS", "starttls", "starttls"],
    ["EIDO_LLAMA_MODEL", "1", undefined],
    ["EIDO_LLAMA_SMALL_MODEL", "1", undefined],
    ["EIDO_LLAMA_SMALL_PORT", "8082", "8082"],
    ["EIDO_TAILNET_HOST", "8443", undefined],
    ["EIDO_STACK_LOG_DIR", "1", undefined],
  ])("%s=%s shows %s", (key, value, expected) => {
    expect(shown(key, value)).toBe(expected)
  })

  it("lists a key that is not set as unset, with no value", () => {
    const view = stackSettingsView({ sha256: "b".repeat(64), settings: {} })
    expect(view.file).toBe(true)
    expect(
      view.settings.find((entry) => entry.key === "EIDO_EDGE_PORT")
    ).toEqual({ key: "EIDO_EDGE_PORT", set: false })
  })
})
