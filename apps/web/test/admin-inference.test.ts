// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { GateInferenceRoutes } from "@eido/schemas"
import type { Signer, Tapper } from "@/lib/admin/connectors"
import {
  bucketProblems,
  changedRows,
  checkedRoutes,
  fallThroughKinds,
  fromRoutes,
  keyFlag,
  listProblem,
  loadInference,
  moveItem,
  newBucket,
  notSaved,
  providerFor,
  removeKey,
  saveRoutes,
  setKey,
  summarize,
  toRoutes,
  toggleKind,
  vendorsFor,
  type DraftBucket,
} from "@/lib/admin/inference"
import { changeStrength } from "@/lib/narrow"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import { controlPrepared, fakeGate, json } from "./fixtures/admin-connectors"
import {
  capabilities,
  emptyRoutes,
  routes,
  routesPrepared,
  sentRoutes,
} from "./fixtures/inference"
import { settingHash } from "./owner-gate"

afterEach(() => {
  vi.unstubAllGlobals()
})

const [summaries, privateAsks, extraction] = fromRoutes(routes)
if (
  summaries === undefined ||
  privateAsks === undefined ||
  extraction === undefined
)
  throw new Error("the fixture list lost a bucket")

const bucket = (patch: Partial<DraftBucket>): DraftBucket => ({
  ...extraction,
  key: "new-x",
  name: "Fresh",
  kinds: ["propose.intents"],
  ...patch,
})

describe("the draft and the wire list", () => {
  it("round-trips a list, sending headroomProxy and escalateTo only when set", () => {
    expect(toRoutes(fromRoutes(routes))).toStrictEqual(routes)
  })

  it("sends a limit as a number and leaves an empty field out", () => {
    const wire = toRoutes([
      bucket({ maxInputTokens: " 1200 " }),
      bucket({ key: "new-y", name: "Other", maxInputTokens: "" }),
    ])
    expect(wire.buckets.map((item) => item.maxInputTokens)).toStrictEqual([
      1200,
      undefined,
    ])
  })

  it("does not send headroomProxy for a vendor with it off", () => {
    const wire = toRoutes([
      bucket({
        provider: { vendor: "openai", model: "m-1", headroomProxy: false },
      }),
    ])
    expect(wire.buckets[0]?.provider).toStrictEqual({
      vendor: "openai",
      model: "m-1",
    })
  })

  it("keys each new bucket on its own", () => {
    expect(newBucket().key).not.toBe(newBucket().key)
  })
})

describe("Proton mail summaries", () => {
  const strict = {
    ...capabilities,
    remoteEligibleKinds: ["ask.plan" as const],
  }
  const lumo = {
    vendor: "lumo",
    model: "lumo-example",
    headroomProxy: false,
  } as const
  const mail = bucket({ kinds: ["digest.summarize"], provider: lumo })

  it("offers every vendor for an eligible kind, Lumo alone for summaries, none otherwise", () => {
    expect(vendorsFor(["ask.plan"], strict)).toStrictEqual(strict.vendors)
    expect(vendorsFor(["digest.summarize"], strict)).toStrictEqual(["lumo"])
    expect(vendorsFor(["ask.answer"], strict)).toStrictEqual([])
    expect(vendorsFor(["digest.summarize", "ask.plan"], strict)).toStrictEqual(
      []
    )
  })

  it("names the source on the wire only when a vendor is in the chain", () => {
    expect(toRoutes([mail]).buckets[0]?.sources).toStrictEqual(["proton-mail"])
    expect(
      toRoutes([bucket({ kinds: ["digest.summarize"] })]).buckets[0]
    ).not.toHaveProperty("sources")
    expect(
      toRoutes([bucket({ kinds: ["ask.plan"], provider: lumo })]).buckets[0]
    ).not.toHaveProperty("sources")
  })

  it("accepts Lumo and refuses another vendor or Headroom for them", () => {
    expect(bucketProblems(mail, [], strict)).toStrictEqual({})
    expect(
      bucketProblems(
        { ...mail, provider: { ...lumo, vendor: "openai" } },
        [],
        strict
      ).provider
    ).toBe(
      "OpenAI cannot take: Summaries. Pick another vendor or a provider on this Mac."
    )
    expect(
      bucketProblems(
        { ...mail, provider: { ...lumo, headroomProxy: true } },
        [],
        strict
      ).provider
    ).toBe("Headroom cannot reach Lumo. Turn Headroom off.")
  })
})

describe("bucketProblems", () => {
  const others = [privateAsks]

  it("accepts a valid bucket", () => {
    expect(bucketProblems(bucket({}), others, capabilities)).toStrictEqual({})
  })

  it("refuses a name the gate would refuse", () => {
    expect(
      bucketProblems(bucket({ name: "" }), others, capabilities).name
    ).toBe(
      "Use 1–64 characters: letters, digits, spaces, . _ -, starting with a letter or digit."
    )
    expect(
      bucketProblems(bucket({ name: "-lead" }), others, capabilities).name
    ).toBeDefined()
    expect(
      bucketProblems(bucket({ name: "a".repeat(65) }), others, capabilities)
        .name
    ).toBeDefined()
    expect(
      bucketProblems(bucket({ name: "a".repeat(64) }), others, capabilities)
        .name
    ).toBeUndefined()
  })

  it("refuses a name another bucket has", () => {
    expect(
      bucketProblems(bucket({ name: "Private asks" }), others, capabilities)
        .name
    ).toBe("Another route already has this name.")
  })

  it("needs a kind, and lets another bucket hold the same one", () => {
    expect(
      bucketProblems(bucket({ kinds: [] }), others, capabilities).kinds
    ).toBe("Pick at least one kind of work.")
    expect(
      bucketProblems(
        bucket({ kinds: ["ask.plan", "ask.answer"] }),
        others,
        capabilities
      ).kinds
    ).toBeUndefined()
  })

  it("names the earlier buckets that hold a kind, and only those", () => {
    const found = fallThroughKinds(
      ["digest.summarize", "ask.plan", "propose.intents"],
      [summaries, privateAsks]
    )
    expect([...found]).toStrictEqual([
      ["digest.summarize", ["Summaries"]],
      ["ask.plan", ["Private asks"]],
    ])
    expect(fallThroughKinds(["ask.plan"], [summaries]).size).toBe(0)
    expect(fallThroughKinds(["ask.plan"], []).size).toBe(0)
  })

  it("takes a limit of 1 to 1,000,000 whole tokens", () => {
    const limit = (text: string) =>
      bucketProblems(bucket({ maxInputTokens: text }), others, capabilities)
        .maxInputTokens
    expect(limit("")).toBeUndefined()
    expect(limit("1")).toBeUndefined()
    expect(limit("1000000")).toBeUndefined()
    expect(limit("0")).toBe("Use a whole number from 1 to 1,000,000.")
    expect(limit("1000001")).toBe("Use a whole number from 1 to 1,000,000.")
    expect(limit("12.5")).toBeDefined()
    expect(limit("-3")).toBeDefined()
    expect(limit("ten")).toBeDefined()
  })

  it("checks a vendor model in the primary and in a step", () => {
    const vendor = {
      vendor: "anthropic",
      model: "",
      headroomProxy: false,
    } as const
    expect(
      bucketProblems(
        bucket({ kinds: ["digest.summarize"], provider: vendor }),
        others,
        capabilities
      ).provider
    ).toBe(
      "Model needs 1–64 characters: letters, digits, . _ : -, starting with a letter or digit."
    )
    expect(
      bucketProblems(
        bucket({ kinds: ["digest.summarize"], steps: [vendor] }),
        others,
        capabilities
      ).steps
    ).toBeDefined()
  })

  it("keeps a kind that may not leave this Mac off a vendor, in the primary or a step", () => {
    const vendor = {
      vendor: "anthropic",
      model: "m-1",
      headroomProxy: false,
    } as const
    expect(
      bucketProblems(
        bucket({ kinds: ["propose.intents"], provider: vendor }),
        others,
        capabilities
      ).provider
    ).toBe(
      "Stays on this Mac: Turning requests into steps. Remove it or use a provider on this Mac."
    )
    expect(
      bucketProblems(
        bucket({ kinds: ["propose.intents"], steps: [vendor] }),
        others,
        capabilities
      ).provider
    ).toBeDefined()
    expect(
      bucketProblems(
        bucket({ kinds: ["propose.intents"], provider: "apple-on-device" }),
        others,
        capabilities
      ).provider
    ).toBeUndefined()
  })
})

describe("listProblem", () => {
  it("is quiet for a good list", () => {
    expect(listProblem(fromRoutes(routes), capabilities)).toBeUndefined()
  })

  it("names the first bucket that needs a fix", () => {
    expect(
      listProblem([summaries, { ...privateAsks, kinds: [] }], capabilities)
    ).toBe("Private asks needs a fix.")
  })

  it("refuses a list over the gate's limit", () => {
    const many = [1, 2, 3, 4, 5].map((n) =>
      bucket({ key: `k${n}`, name: `B${n}`, kinds: [] })
    )
    expect(listProblem(many, capabilities)).toBe("There is room for 4 routes.")
  })
})

describe("keyFlag", () => {
  const keys = (set: string[]) => (vendor: string) => set.includes(vendor)
  const vendor = (name: "anthropic" | "openai") =>
    ({ vendor: name, model: "m-1", headroomProxy: false }) as const

  it("is empty when every vendor named has a key", () => {
    expect(keyFlag(summaries, keys(["anthropic"]))).toBeUndefined()
    expect(keyFlag(privateAsks, keys([]))).toBeUndefined()
  })

  it("says where a request goes when the primary has no key", () => {
    expect(keyFlag(bucket({ provider: vendor("openai") }), keys([]))).toBe(
      "No OpenAI key. Falls back to the local model."
    )
    expect(keyFlag(summaries, keys([]))).toBe(
      "No Anthropic key. Skips to step 1."
    )
  })

  it("flags a step with no key by its place", () => {
    expect(
      keyFlag(
        bucket({
          provider: "local",
          steps: ["apple-on-device", vendor("openai")],
        }),
        keys([])
      )
    ).toBe("No OpenAI key. Step 2 is skipped.")
  })
})

describe("editing helpers", () => {
  it("adds and removes a kind, keeping the picker's order", () => {
    const added = toggleKind(bucket({ kinds: ["ask.answer"] }), "ask.plan")
    expect(added.kinds).toStrictEqual(["ask.plan", "ask.answer"])
    expect(toggleKind(added, "ask.plan").kinds).toStrictEqual(["ask.answer"])
  })

  it("moves one place and stays put at an edge", () => {
    expect(moveItem(["a", "b", "c"], 1, -1)).toStrictEqual(["b", "a", "c"])
    expect(moveItem(["a", "b", "c"], 1, 1)).toStrictEqual(["a", "c", "b"])
    expect(moveItem(["a", "b", "c"], 0, -1)).toStrictEqual(["a", "b", "c"])
    expect(moveItem(["a", "b", "c"], 2, 1)).toStrictEqual(["a", "b", "c"])
    expect(moveItem(["a"], 5, 1)).toStrictEqual(["a"])
  })

  it("starts a vendor from the first the gate offers, and keeps the one in place", () => {
    expect(providerFor("vendor", capabilities, "local", [])).toStrictEqual({
      vendor: "anthropic",
      model: "",
      headroomProxy: false,
    })
    const current = {
      vendor: "gemini",
      model: "g-1",
      headroomProxy: true,
    } as const
    expect(providerFor("vendor", capabilities, current, [])).toBe(current)
    expect(
      providerFor("vendor", { ...capabilities, vendors: [] }, "local", [])
    ).toBeUndefined()
    expect(providerFor("apple-on-device", capabilities, current, [])).toBe(
      "apple-on-device"
    )
  })
})

describe("summarize", () => {
  const saved = fromRoutes(routes)

  it("finds nothing to sign in an untouched list", () => {
    expect(changedRows(summarize(saved, saved))).toStrictEqual([])
  })

  it("names an added bucket and a removed one", () => {
    const fresh = bucket({
      kinds: ["propose.intents"],
      provider: "apple-on-device",
    })
    const rows = changedRows(summarize(saved.slice(0, 2), [saved[0]!, fresh]))
    expect(rows).toStrictEqual([
      {
        key: "new-x",
        name: "Fresh",
        status: "added",
        detail: "Apple on-device · Turning requests into steps",
      },
      {
        key: "saved-1",
        name: "Private asks",
        status: "removed",
        detail: "",
      },
    ])
  })

  it("describes each kind of edit", () => {
    const edited: DraftBucket = {
      ...summaries,
      name: "Digests",
      kinds: ["digest.summarize", "extraction.fields"],
      maxInputTokens: "",
      provider: {
        vendor: "anthropic",
        model: "claude-example-2",
        headroomProxy: true,
      },
      steps: ["apple-on-device", "local"],
    }
    const [row] = changedRows(summarize([summaries], [edited]))
    expect(row?.status).toBe("edited")
    expect(row?.detail).toBe(
      [
        "Name Summaries → Digests",
        "Facts in documents added",
        "Shortening long chats removed",
        "Max input 8000 → no limit",
        "Provider Anthropic claude-example-1 through Headroom → Anthropic claude-example-2 through Headroom",
        "step 2 Local model added",
      ].join(" · ")
    )
  })

  it("says that a vendor is no longer reached through Headroom", () => {
    const { provider } = summaries
    if (typeof provider === "string") throw new Error("expected a vendor")
    const direct: DraftBucket = {
      ...summaries,
      provider: { ...provider, headroomProxy: false },
    }
    expect(changedRows(summarize([summaries], [direct]))[0]?.detail).toBe(
      "Provider Anthropic claude-example-1 through Headroom → Anthropic claude-example-1"
    )
  })

  it("notices a changed step and a dropped step", () => {
    const withSteps = {
      ...summaries,
      steps: ["apple-on-device", "local"] as const,
    }
    const [changed] = changedRows(
      summarize([withSteps], [{ ...withSteps, steps: ["local"] }])
    )
    expect(changed?.detail).toBe(
      "step 1 Apple on-device → Local model · step 2 Local model removed"
    )
  })

  it("notices a move and reports the positions", () => {
    const rows = changedRows(
      summarize(saved, [saved[1]!, saved[0]!, saved[2]!])
    )
    expect(rows.map((row) => [row.name, row.detail])).toStrictEqual([
      ["Private asks", "moved from position 2 to 1"],
      ["Summaries", "moved from position 1 to 2"],
    ])
  })
})

describe("checkedRoutes", () => {
  const list: GateInferenceRoutes = toRoutes(fromRoutes(routes))

  it("accepts the list the gate prepared for what was sent", async () => {
    expect(await checkedRoutes(list, routesPrepared(list))).toBe(true)
  })

  it("refuses a list that is not the one sent", async () => {
    const other = routesPrepared({ buckets: list.buckets.slice(0, 2) })
    expect(await checkedRoutes(list, other)).toBe(false)
  })

  it("refuses a hash that is not over the list it returned", async () => {
    const prepared = routesPrepared(list)
    expect(
      await checkedRoutes(list, { ...prepared, payloadHash: "0".repeat(64) })
    ).toBe(false)
  })

  it("refuses a challenge that is not over these values", async () => {
    const prepared = routesPrepared(list)
    expect(
      await checkedRoutes(list, { ...prepared, challenge: "A".repeat(43) })
    ).toBe(false)
  })
})

describe("loadInference", () => {
  it("reads the list and the capabilities together", async () => {
    const gate = fakeGate({
      "GET /inference/routes": () => json(200, routes),
      "GET /inference/capabilities": () => json(200, capabilities),
    })
    vi.stubGlobal("fetch", gate.fetch)
    expect(await loadInference()).toStrictEqual({
      kind: "ok",
      status: 200,
      value: { routes, capabilities },
    })
  })

  it("fails whole when either answer is unusable", async () => {
    vi.stubGlobal(
      "fetch",
      fakeGate({
        "GET /inference/routes": () => json(200, routes),
        "GET /inference/capabilities": () => json(200, { vendors: 3 }),
      }).fetch
    )
    expect((await loadInference()).kind).toBe("invalid")
    vi.stubGlobal(
      "fetch",
      fakeGate({
        "GET /inference/routes": () => json(500, {}),
        "GET /inference/capabilities": () => json(200, capabilities),
      }).fetch
    )
    expect((await loadInference()).kind).toBe("refused")
  })
})

/** A signer that confirms at once and records what it was shown. */
function confirming() {
  const shown: (Parameters<Tapper>[0] & { payloadHash?: string })[] = []
  const signed: Signer = (change, send) => {
    shown.push(change)
    return send()
  }
  const tapped: Tapper = (change, send) => {
    shown.push(change)
    return send()
  }
  return { signed, confirm: { signed, tapped }, shown }
}

describe("saveRoutes", () => {
  const draft = fromRoutes(routes)
  const wire = toRoutes(draft)
  const fields = [["Summaries", "Edited"]] as const
  /** Nothing saved before, so every bucket is new and takes the passkey. */
  const none = emptyRoutes

  function stub(extra: Record<string, () => Response> = {}) {
    const gate = fakeGate({
      "POST /inference/routes/prepare": (call) =>
        json(
          200,
          routesPrepared(
            // The gate answers with the list it was sent.
            sentRoutes(call.body)
          )
        ),
      "POST /inference/routes/complete": () => json(200, { saved: true }),
      ...extra,
    })
    vi.stubGlobal("fetch", gate.fetch)
    stubPasskey(() => Promise.resolve(new FakeCredential()))
    return gate
  }

  it("sends the whole list for signing and the signature with it", async () => {
    const gate = stub()
    const { confirm, shown } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "saved",
    })
    expect(
      gate.calls.map((call) => `${call.method} ${call.path}`)
    ).toStrictEqual([
      "POST /inference/routes/prepare",
      "POST /inference/routes/complete",
    ])
    expect(gate.calls[0]?.body).toStrictEqual({
      routes: wire,
      replaces: settingHash(emptyRoutes),
    })
    expect(gate.calls[1]?.body).toStrictEqual({
      routes: wire,
      authorization: {
        id: "routes-1",
        nonce: "R".repeat(43),
        assertion: FAKE_ASSERTION,
      },
    })
    expect(shown).toStrictEqual([
      {
        action: "Save 3 routes",
        fields,
        payloadHash: routesPrepared(wire).payloadHash,
      },
    ])
  })

  it("says one bucket in the singular", async () => {
    stub()
    const { confirm, shown } = confirming()
    await saveRoutes(confirm, none, draft.slice(0, 1), fields)
    expect(shown[0]?.action).toBe("Save 1 route")
  })

  it("signs nothing when the gate prepared another list", async () => {
    const gate = stub({
      "POST /inference/routes/prepare": () =>
        json(200, routesPrepared({ buckets: wire.buckets.slice(0, 1) })),
    })
    const { confirm, shown } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "refused",
      reason: "eido prepared another list, so nothing was signed",
    })
    expect(shown).toStrictEqual([])
    expect(gate.calls.map((call) => call.path)).toStrictEqual([
      "/inference/routes/prepare",
    ])
  })

  it("passes the gate's own reason through", async () => {
    stub({
      "POST /inference/routes/prepare": () =>
        json(422, {
          code: "invalid_request",
          message: "Kind ask.plan cannot go to a vendor.",
        }),
    })
    const { confirm } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "refused",
      reason: 'Kind "Planning a search" cannot go to a vendor.',
    })
  })

  it("names a refused signature in words, not a code", async () => {
    stub({
      "POST /inference/routes/complete": () =>
        json(403, { code: "verification_failed", message: "Bad signature" }),
    })
    const { confirm } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "refused",
      reason: "your passkey was not accepted",
    })
  })

  it("reports a cancelled passkey prompt and sends nothing more", async () => {
    const gate = stub()
    stubPasskey(() => Promise.resolve(null))
    const { confirm } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "cancelled",
    })
    expect(gate.calls.map((call) => call.path)).toStrictEqual([
      "/inference/routes/prepare",
    ])
  })

  it("ends the session on a 401 at prepare", async () => {
    stub({ "POST /inference/routes/prepare": () => json(401, {}) })
    const { confirm } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "expired",
    })
  })

  it("says no answer from your Mac", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
    const { confirm } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "refused",
      reason: "no answer from your Mac",
    })
  })

  it("says an unusable answer was not understood", async () => {
    stub({ "POST /inference/routes/prepare": () => json(200, { id: 1 }) })
    const { confirm } = confirming()
    expect(await saveRoutes(confirm, none, draft, fields)).toStrictEqual({
      kind: "refused",
      reason: "eido's answer could not be read",
    })
  })

  it("takes a route away on a tap, with the whole list left and no passkey", async () => {
    const gate = stub({ "POST /control/narrow": () => json(200, {}) })
    const passkey = vi.fn(() => Promise.resolve(new FakeCredential()))
    stubPasskey(passkey)
    const { confirm, shown } = confirming()
    const left = draft.slice(0, 2)
    expect(await saveRoutes(confirm, routes, left, fields)).toStrictEqual({
      kind: "saved",
    })
    expect(gate.calls).toMatchObject([
      {
        path: "/control/narrow",
        body: {
          target: "inference-routes",
          value: toRoutes(left),
          replaces: settingHash(routes),
        },
      },
    ])
    expect(passkey).not.toHaveBeenCalled()
    expect(shown).toStrictEqual([{ action: "Remove these routes", fields }])
  })

  it("asks for the passkey after all when the gate says it opens something", async () => {
    const gate = stub({
      "POST /control/narrow": () =>
        json(409, { code: "opens_access", message: "opens" }),
    })
    const { confirm } = confirming()
    expect(
      await saveRoutes(confirm, routes, draft.slice(0, 2), fields)
    ).toStrictEqual({ kind: "saved" })
    expect(gate.calls.map((call) => call.path)).toStrictEqual([
      "/control/narrow",
      "/inference/routes/prepare",
      "/inference/routes/complete",
    ])
  })

  it.each([
    ["to sign", "POST /inference/routes/prepare", none],
    ["to take a route away", "POST /control/narrow", routes],
  ])(
    "saves nothing when another list is in force: %s",
    async (_name, route, inForce) => {
      const gate = stub({
        [route]: () => json(409, { code: "stale", message: "changed" }),
      })
      const passkey = vi.fn(() => Promise.resolve(new FakeCredential()))
      stubPasskey(passkey)
      const { confirm } = confirming()
      expect(
        await saveRoutes(confirm, inForce, draft.slice(0, 2), fields)
      ).toStrictEqual({ kind: "stale" })
      expect(gate.calls).toHaveLength(1)
      expect(passkey).not.toHaveBeenCalled()
    }
  )

  it("does not call a removal closed when it hands requests to a vendor below", () => {
    const [local, vendor] = [
      { name: "local", kinds: ["ask.plan"], provider: "local" },
      {
        name: "vendor",
        kinds: ["ask.plan"],
        provider: { vendor: "anthropic", model: "model-a" },
      },
    ] as const satisfies GateInferenceRoutes["buckets"]
    expect(
      changeStrength(
        "inference-routes",
        {
          buckets: [
            { ...local, kinds: [...local.kinds] },
            { ...vendor, kinds: [...vendor.kinds] },
          ],
        },
        { buckets: [{ ...vendor, kinds: [...vendor.kinds] }] }
      )
    ).toBe("passkey")
  })
})

describe("vendor keys", () => {
  const KEY = "sk-example-0000-aaaa"

  function stub(
    vendor: "anthropic" | "gemini",
    extra: Record<string, () => Response> = {}
  ) {
    const gate = fakeGate({
      "POST /inference/keys/prepare": () =>
        json(
          200,
          controlPrepared(`inference_key:${vendor}`, {
            action: "inference.key.set",
            vendor,
            ...(vendor === "gemini"
              ? { notice: "use a billing-enabled (paid tier) key" }
              : {}),
          })
        ),
      "POST /inference/keys/set": () => json(200, { vendor, action: "set" }),
      "POST /inference/keys/remove": () =>
        json(200, { vendor, action: "remove" }),
      ...extra,
    })
    vi.stubGlobal("fetch", gate.fetch)
    stubPasskey(() => Promise.resolve(new FakeCredential()))
    return gate
  }

  it("sends the key only with the signed approval, read at send time", async () => {
    const gate = stub("anthropic")
    const { signed, shown } = confirming()
    let typed = KEY
    const result = await setKey(signed, "anthropic", () => typed)
    expect(result).toStrictEqual({ kind: "saved" })
    expect(shown[0]?.fields).toStrictEqual([
      ["Vendor", "Anthropic"],
      ["Host", "api.anthropic.com"],
    ])
    expect(gate.calls[0]?.body).toStrictEqual({
      vendor: "anthropic",
      action: "set",
    })
    expect(gate.calls[1]).toMatchObject({
      path: "/inference/keys/set",
      body: { vendor: "anthropic", key: KEY },
    })
    typed = ""
  })

  it("warns about a paid-tier key for Gemini, in what is signed", async () => {
    stub("gemini")
    const { signed, shown } = confirming()
    await setKey(signed, "gemini", () => KEY)
    expect(shown[0]?.fields).toContainEqual([
      "Notice",
      "Use a billing-enabled (paid tier) key",
    ])
  })

  it("removes a key on a tap, with no ceremony", async () => {
    const gate = stub("anthropic")
    const { confirm, shown } = confirming()
    expect(await removeKey(confirm.tapped, "anthropic")).toStrictEqual({
      kind: "saved",
    })
    expect(shown).toStrictEqual([
      {
        action: "Remove the Anthropic key",
        fields: [
          ["Vendor", "Anthropic"],
          ["Effect", "Deletes it from your Mac"],
        ],
      },
    ])
    expect(gate.calls).toMatchObject([
      { path: "/inference/keys/remove", body: { vendor: "anthropic" } },
    ])
  })

  it("refuses a key that is too short or has a space, before asking the gate", async () => {
    const gate = stub("anthropic")
    const { signed } = confirming()
    for (const typed of ["short", "has a space in it", ""])
      expect(await setKey(signed, "anthropic", () => typed)).toStrictEqual({
        kind: "refused",
        reason: "a key is 8–512 printable characters with no spaces",
      })
    expect(gate.calls).toStrictEqual([])
  })

  it("signs nothing when the gate prepared another change", async () => {
    stub("anthropic", {
      "POST /inference/keys/prepare": () =>
        json(
          200,
          controlPrepared("inference_key:anthropic", {
            action: "inference.key.remove",
            vendor: "anthropic",
          })
        ),
    })
    const { signed, shown } = confirming()
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "refused",
      reason: "eido prepared another key change, so nothing was signed",
    })
    expect(shown).toStrictEqual([])
  })

  it("reports the gate's reason for a refusal, a cancelled prompt and an ended session", async () => {
    stub("anthropic", {
      "POST /inference/keys/set": () =>
        json(503, { code: "busy", message: "The gate is busy." }),
    })
    const { signed } = confirming()
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "refused",
      reason: "The gate is busy.",
    })
    stub("anthropic")
    stubPasskey(() => Promise.resolve(null))
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "cancelled",
    })
    stub("anthropic", {
      "POST /inference/keys/prepare": () => json(401, {}),
    })
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "expired",
    })
  })

  it("reports an unreachable gate at prepare", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
    const { signed } = confirming()
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "refused",
      reason: "no answer from your Mac",
    })
  })
})

describe("notSaved", () => {
  it("states the reason and that the list is unchanged, with one full stop", () => {
    expect(notSaved("no answer from your Mac")).toBe(
      "Not saved: no answer from your Mac. Nothing changed."
    )
    expect(notSaved("Kind ask.plan cannot go to a vendor.")).toBe(
      "Not saved: Kind ask.plan cannot go to a vendor. Nothing changed."
    )
  })
})
