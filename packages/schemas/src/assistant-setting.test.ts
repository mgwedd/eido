import { describe, expect, it } from "vitest"

import { parseAssistantSetting } from "./assistant-setting"

describe("parseAssistantSetting", () => {
  it("is off when no relay URL is set", () => {
    expect(parseAssistantSetting({})).toBeUndefined()
    expect(
      parseAssistantSetting({ EIDO_ASSISTANT_RELAY_URL: "" })
    ).toBeUndefined()
  })

  it("puts every surface within the ceiling when none is named", () => {
    expect(
      parseAssistantSetting({
        EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23927",
      })
    ).toEqual({
      host: "127.0.0.1",
      port: 23927,
      surfaces: [
        "status",
        "things",
        "calendar_busy",
        "calendar",
        "reminders",
        "proposals",
        "replies",
        "answers",
        "email",
        "texts",
        "look",
      ],
    })
  })

  it("reads an IPv6 loopback URL and named surfaces in a fixed order", () => {
    expect(
      parseAssistantSetting({
        EIDO_ASSISTANT_RELAY_URL: "http://[::1]:23927/",
        EIDO_ASSISTANT_SURFACES: " proposals,status, things ,things",
      })
    ).toEqual({
      host: "::1",
      port: 23927,
      surfaces: ["status", "things", "proposals"],
    })
  })

  it("lets the owner turn the status surface off", () => {
    expect(
      parseAssistantSetting({
        EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23927",
        EIDO_ASSISTANT_SURFACES: "calendar_busy",
      })?.surfaces
    ).toEqual(["calendar_busy"])
  })

  it.each([
    "https://127.0.0.1:23927",
    "http://127.0.0.1",
    "http://localhost:23927",
    "http://10.0.0.2:23927",
    "http://example.ts.net:23927",
    "http://user:password@127.0.0.1:23927",
    "http://127.0.0.1:23927/agent",
    "http://127.0.0.1:23927/?x=1",
    "not a url",
  ])("refuses %s", (url) => {
    expect(() =>
      parseAssistantSetting({ EIDO_ASSISTANT_RELAY_URL: url })
    ).toThrow(/EIDO_ASSISTANT_RELAY_URL must be/)
  })

  it("refuses an unknown surface by name", () => {
    expect(() =>
      parseAssistantSetting({
        EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23927",
        EIDO_ASSISTANT_SURFACES: "status,mail",
      })
    ).toThrow(/names "mail"/)
  })

  it("refuses surfaces without a relay", () => {
    expect(() =>
      parseAssistantSetting({ EIDO_ASSISTANT_SURFACES: "things" })
    ).toThrow(/needs EIDO_ASSISTANT_RELAY_URL/)
  })
})
