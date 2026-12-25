import type { GateInferenceRoutes, GateSettingsTools } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { routeChanges, toolChanges } from "@/lib/settings-changes"

type Bucket = GateInferenceRoutes["buckets"][number]
type Limit = GateSettingsTools["tools"][number]

const cloud: Bucket = {
  name: "cloud",
  kinds: ["ask.plan"],
  provider: { vendor: "anthropic", model: "example-1" },
}
const device: Bucket = {
  name: "device",
  kinds: ["reply.prepare"],
  provider: "apple-on-device",
}
const lines = (before: Bucket[], after: Bucket[]) =>
  routeChanges({ buckets: before }, { buckets: after }).map(
    ({ name, text }) => `${name}: ${text}`
  )

describe("routeChanges", () => {
  it.each<[string, Bucket[], Bucket[], string[]]>([
    [
      "work that starts to leave the Mac",
      [],
      [cloud],
      ["Planning a search: Local model → Anthropic example-1, leaves your Mac"],
    ],
    [
      "work that comes back",
      [cloud],
      [],
      ["Planning a search: Anthropic example-1 → Local model"],
    ],
    [
      "each kind on its own line, asked for or not",
      [{ ...device, kinds: ["reply.prepare", "voice.turn"] }],
      [cloud, device],
      [
        "Planning a search: Local model → Anthropic example-1, leaves your Mac",
        "Voice: Apple on-device → Local model",
      ],
    ],
    [
      "another vendor's model",
      [cloud],
      [{ ...cloud, provider: { vendor: "openai", model: "example-2" } }],
      [
        "Planning a search: Anthropic example-1 → OpenAI example-2, leaves your Mac",
      ],
    ],
    [
      "a vendor that is only tried second",
      [device],
      [{ ...device, escalateTo: [{ vendor: "gemini", model: "example-3" }] }],
      [
        "Preparing replies: Apple on-device → Apple on-device, then Gemini example-3, leaves your Mac",
      ],
    ],
    [
      "the way to the same vendor",
      [cloud],
      [
        {
          ...cloud,
          provider: {
            vendor: "anthropic",
            model: "example-1",
            headroomProxy: true,
          },
        },
      ],
      [
        "Planning a search: Anthropic example-1 → Anthropic example-1 through Headroom, leaves your Mac",
      ],
    ],
    [
      "how much may go",
      [{ ...cloud, maxInputTokens: 500 }],
      [cloud],
      [
        "Planning a search: Anthropic example-1, up to 500 tokens → Anthropic example-1, leaves your Mac",
      ],
    ],
    [
      "which mail may go",
      [],
      [
        {
          name: "mail",
          kinds: ["digest.summarize"],
          sources: ["proton-mail"],
          provider: { vendor: "lumo", model: "example-4" },
        },
      ],
      [
        "Summaries: Local model → Lumo example-4, only for Proton mail, leaves your Mac",
      ],
    ],
    [
      "which of two routes comes first",
      [{ ...cloud, name: "mac", provider: "local" }, cloud],
      [cloud, { ...cloud, name: "mac", provider: "local" }],
      [
        "Planning a search: Local model; else Anthropic example-1 → Anthropic example-1; else Local model, leaves your Mac",
      ],
    ],
    [
      "a new name for the same route",
      [device],
      [{ ...device, name: "phone" }],
      ["Preparing replies: Apple on-device (device) → Apple on-device (phone)"],
    ],
    [
      "nothing when a route only moves past one that takes other work",
      [cloud, device],
      [device, cloud],
      [],
    ],
  ])("says %s", (_name, before, after, expected) => {
    expect(lines(before, after)).toEqual(expected)
  })
})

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
