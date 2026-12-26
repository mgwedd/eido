import { describe, expect, it } from "vitest"
import type {
  GateInferenceRoutes,
  GateMessagesAllowlist,
  GatePassSettings,
} from "@eido/schemas"
import { changeStrength } from "@/lib/narrow"

const folder = (id: string, name = id) => ({ id, name, token: "TOKEN1" })

describe("changeStrength", () => {
  it("takes a tap when a folder goes, and the passkey when one is added or renamed", () => {
    const before = { folders: [folder("a"), folder("b")] }
    const strength = (folders: ReturnType<typeof folder>[]) =>
      changeStrength("proton-drive", before, { folders })
    expect(strength([folder("b")])).toBe("tap")
    expect(strength([])).toBe("tap")
    expect(strength([folder("a"), folder("b"), folder("c")])).toBe("passkey")
    expect(strength([folder("a", "Renamed")])).toBe("passkey")
  })

  it("asks for the passkey when the setting in force is not known", () => {
    expect(
      changeStrength("messages-conversations", undefined, { conversations: [] })
    ).toBe("passkey")
  })

  it("reads fewer conversations as closing and a swapped one as opening", () => {
    const before = { conversations: ["one", "two"] }
    const strength = (conversations: string[]) =>
      changeStrength("messages-conversations", before, { conversations })
    expect(strength(["two"])).toBe("tap")
    expect(strength(["two", "three"])).toBe("passkey")
  })

  it("reads the rule for people whole: exceptions close, the rule itself opens", () => {
    const rule = { conversations: ["group"], everyoneWrittenTo: true as const }
    const strength = (before: GateMessagesAllowlist, after: typeof before) =>
      changeStrength("messages-conversations", before, after)
    expect(strength(rule, { ...rule, except: ["one"] })).toBe("tap")
    expect(strength(rule, { conversations: ["group"] })).toBe("tap")
    expect(strength({ ...rule, except: ["one"] }, rule)).toBe("passkey")
    expect(strength({ conversations: ["group"] }, rule)).toBe("passkey")
    expect(strength(rule, { conversations: ["group", "one"] })).toBe("passkey")
  })

  it("lets a tool limit only tighten on a tap", () => {
    const before = {
      tools: [{ name: "a_tool", enabled: true, approval: "step-up" as const }],
    }
    const strength = (
      tools: {
        name: string
        enabled: boolean
        approval: "none" | "step-up" | "signed"
      }[]
    ) => changeStrength("settings-tools", before, { tools })
    const limit = (
      enabled: boolean,
      approval: "none" | "step-up" | "signed"
    ) => ({
      name: "a_tool",
      enabled,
      approval,
    })
    expect(strength([limit(false, "none")])).toBe("tap")
    expect(strength([limit(true, "signed")])).toBe("tap")
    expect(strength([limit(true, "none")])).toBe("passkey")
    // Leaving a limit out puts the tool back on its default, which may be looser.
    expect(strength([])).toBe("passkey")
    const other = { ...limit(true, "signed"), name: "b_tool" }
    expect(strength([limit(true, "step-up"), other])).toBe("passkey")
    expect(
      strength([limit(true, "step-up"), { ...other, enabled: false }])
    ).toBe("tap")
  })

  it("reads a Proton Pass change as closing only when keys or the token go", () => {
    const key = (vendor: "lumo" | "gemini") => ({
      vendor,
      shareId: "s",
      itemId: "i",
      title: "Key",
      field: "password",
    })
    const before: GatePassSettings = {
      token: "keep",
      tokenExpiresOn: "2099-01-01",
      keys: [key("lumo"), key("gemini")],
    }
    const strength = (after: GatePassSettings) =>
      changeStrength("proton-pass", before, after)
    expect(strength({ ...before, keys: [key("lumo")] })).toBe("tap")
    expect(strength({ token: "remove", keys: [] })).toBe("tap")
    expect(strength({ ...before, tokenExpiresOn: "2100-01-01" })).toBe(
      "passkey"
    )
    expect(strength({ ...before, token: "set" })).toBe("passkey")
    expect(strength({ ...before, manager: "proton_pass" })).toBe("tap")
    expect(strength({ manager: "bitwarden", token: "keep", keys: [] })).toBe(
      "passkey"
    )
    expect(
      strength({ ...before, keys: [{ ...key("lumo"), field: "other" }] })
    ).toBe("passkey")
  })

  it("does not call a reordered route list closing", () => {
    const bucket = (
      name: string,
      kind: "ask.plan" | "ask.answer"
    ): GateInferenceRoutes["buckets"][number] => ({
      name,
      kinds: [kind],
      provider: "local",
    })
    const [a, b] = [bucket("a", "ask.plan"), bucket("b", "ask.answer")]
    const strength = (buckets: GateInferenceRoutes["buckets"]) =>
      changeStrength("inference-routes", { buckets: [a, b] }, { buckets })
    expect(strength([b])).toBe("tap")
    expect(strength([b, a])).toBe("passkey")
  })
})
