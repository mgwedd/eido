import { describe, expect, it } from "vitest"
import { validateAskSettingsProposal } from "./index"

const pin = (ceremony: Record<string, unknown>) => ({
  what: "connector notes manifest",
  from: "not pinned",
  to: "reviewed manifest (2 tools), connector on",
  ceremony: { purpose: "manifest.pin", target: "notes", ...ceremony },
})

const first = {
  route: "/connector-settings/notes/pin",
  payload: { operations: ["notes.list", "notes.read"] },
}

describe("AskSettingsProposal first pin", () => {
  it("accepts the tool names the owner is shown over the pin route", () => {
    expect(validateAskSettingsProposal(pin(first)).ok).toBe(true)
  })

  it("refuses a route that is not the connector's pin route", () => {
    expect(
      validateAskSettingsProposal(
        pin({ ...first, route: "/connector-settings/notes/pin/decision" })
      ).ok
    ).toBe(false)
    expect(
      validateAskSettingsProposal(
        pin({ ...first, route: "/permissions/tools" })
      ).ok
    ).toBe(false)
  })

  it("refuses a pin with no tools", () => {
    expect(
      validateAskSettingsProposal(
        pin({ ...first, payload: { operations: [] } })
      ).ok
    ).toBe(false)
  })

  it("refuses a payload that carries anything besides the tool names", () => {
    expect(
      validateAskSettingsProposal(
        pin({
          ...first,
          payload: { operations: ["notes.list"], scopes: ["mail.read"] },
        })
      ).ok
    ).toBe(false)
  })
})
