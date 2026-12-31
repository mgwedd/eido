import { describe, expect, it } from "vitest"
import {
  createRegistry,
  FORBIDDEN_TOOLS,
  type ToolDefinition,
  type ToolKind,
} from "./registry"

function tool(name: string, kind: ToolKind): ToolDefinition {
  return {
    name,
    kind,
    description: `${name} test tool`,
    inputSchema: { type: "object" },
    parse: () => ({ ok: true, value: undefined }),
    run: () => Promise.resolve({ type: "text", text: "ok" }),
  }
}

describe("tool registry defaults", () => {
  const registry = createRegistry([
    tool("settings_read", "read"),
    tool("ui_preference_set", "reversible-write"),
    tool("connector_pin_prepare", "signed-prepare"),
  ])

  it("turns reads on with no approval, reversible writes on with step-up, signed ceremonies on with signed", () => {
    expect(registry.defaults()).toEqual({
      settings_read: { enabled: true, approval: "none" },
      ui_preference_set: { enabled: true, approval: "step-up" },
      connector_pin_prepare: { enabled: true, approval: "signed" },
    })
  })

  it("hands out a copy, so a caller cannot loosen the shipped limits", () => {
    const table = registry.defaults()
    const entry = table.settings_read
    if (entry === undefined) throw new Error("missing entry")
    entry.approval = "none"
    const again = registry.defaults().connector_pin_prepare
    entry.enabled = false
    expect(again).toEqual({ enabled: true, approval: "signed" })
    expect(registry.defaults().settings_read?.enabled).toBe(true)
  })

  it("looks a tool up by name and returns nothing for an unknown name", () => {
    expect(registry.get("settings_read")?.kind).toBe("read")
    expect(registry.get("nope")).toBeUndefined()
  })
})

describe("tool registry refusals", () => {
  it.each([...FORBIDDEN_TOOLS])(
    "never accepts the forbidden tool %s",
    (name) => {
      expect(() => createRegistry([tool(name, "signed-prepare")])).toThrow(
        `tool "${name}" is never offered`
      )
    }
  )

  it("lists the capabilities the invariants rule out", () => {
    expect([...FORBIDDEN_TOOLS].sort()).toEqual([
      "access_rules_change",
      "money_move",
      "passkey_add",
      "passkey_revoke",
      "permanent_delete",
      "permission_override_set",
      "stack_control",
      "update_install",
    ])
  })

  it.each([
    "access_close",
    "rules_access_prepare",
    "passkey_recover",
    "stack_stop",
    "stack_settings_set",
    "control_narrow",
    "login_item_set",
  ])("invariant: refuses %s, which the owner alone may do", (name) => {
    expect(() => createRegistry([tool(name, "read")])).toThrow(
      `tool "${name}" is never offered`
    )
  })

  it("rejects a duplicate name", () => {
    expect(() =>
      createRegistry([tool("a_tool", "read"), tool("a_tool", "read")])
    ).toThrow('tool "a_tool" is twice')
  })

  it.each(["Bad", "has-dash", "_lead", "trail_", "double__under", "1st", ""])(
    "rejects the name %j",
    (name) => {
      expect(() => createRegistry([tool(name, "read")])).toThrow(
        "is not lowercase words with _"
      )
    }
  )
})
