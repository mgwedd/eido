import type { GateSettingsTools } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { toolChanges } from "@/lib/settings-changes"

type Limit = GateSettingsTools["tools"][number]

describe("toolChanges", () => {
  const limit = (
    name: string,
    enabled: boolean,
    approval: Limit["approval"] = "none"
  ): Limit => ({ name, enabled, approval })
  it.each<[string, Limit[], Limit[], string[]]>([
    [
      "a tool that goes off",
      [],
      [limit("docs", false)],
      ["docs: as eido ships it → off"],
    ],
    [
      "a tool that comes on, with what it asks for",
      [limit("docs", false)],
      [limit("docs", true, "step-up")],
      ["docs: off → on, needs a recent passkey"],
    ],
    [
      "a weaker approval",
      [limit("docs", true, "signed")],
      [limit("docs", true)],
      ["docs: on, needs your passkey each time → on, no approval"],
    ],
    [
      "another approval on a tool that is off",
      [limit("docs", false, "signed")],
      [limit("docs", false)],
      ["docs: off, needs your passkey each time → off, no approval"],
    ],
    [
      "a limit that is left out, and one nobody asked about",
      [limit("docs", false), limit("tools", false)],
      [limit("tools", true)],
      ["docs: off → as eido ships it", "tools: off → on, no approval"],
    ],
    [
      "nothing when the list only has another order",
      [limit("docs", false), limit("tools", true)],
      [limit("tools", true), limit("docs", false)],
      [],
    ],
  ])("says %s", (_name, before, after, expected) => {
    expect(
      toolChanges({ tools: before }, { tools: after }).map(
        ({ name, text }) => `${name}: ${text}`
      )
    ).toEqual(expected)
  })
})
