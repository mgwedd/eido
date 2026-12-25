import { payloadHash } from "@eido/gate"
import type { SettingsClient } from "@eido/gate"
import type { GateFileRoots, GateInferenceRoutes } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import {
  createFileRootPrepareTool,
  createFileRootsReadTool,
  createGateSettingsToolkit,
  createInferenceRoutePrepareTool,
  createInferenceRoutesReadTool,
  FORBIDDEN_TOOLS,
  movedRoutes,
} from "./index"

const ROUTES: GateInferenceRoutes = {
  buckets: [
    {
      name: "cloud",
      kinds: ["ask.plan"],
      provider: { vendor: "anthropic", model: "test-model" },
    },
    {
      name: "device",
      kinds: ["digest.summarize", "propose.intents"],
      provider: "apple-on-device",
      escalateTo: ["local"],
    },
  ],
}

const ROOTS: GateFileRoots = {
  roots: [
    {
      id: "notes",
      root: {
        path: "/Users/example/Notes",
        dev: "16777234",
        ino: "4242",
        trashDir: ".eido-trash",
      },
    },
  ],
}

function routesReader(routes: GateInferenceRoutes = ROUTES) {
  return { routes: () => Promise.resolve(structuredClone(routes)) }
}

function rootsReader(roots: GateFileRoots = ROOTS) {
  return { roots: () => Promise.resolve(structuredClone(roots)) }
}

describe("the settings toolkit's default table", () => {
  const unused = (): Promise<never> =>
    Promise.reject(new Error("not read here"))
  const gate: SettingsClient = {
    view: unused,
    tools: unused,
    stack: unused,
    inferenceCapabilities: unused,
    models: unused,
    webSessionKey: unused,
    webSessionLive: unused,
    recordToolCall: unused,
  }
  const { registry } = createGateSettingsToolkit({
    docsRoot: "/nonexistent",
    gate,
    inference: { routes: unused },
    files: { roots: unused },
    posture: () => ({ fenced: false }),
  })

  it("turns every read on with no approval and gates every prepare behind a signature", () => {
    expect(registry.defaults()).toEqual({
      docs: { enabled: true, approval: "none" },
      tools: { enabled: true, approval: "none" },
      settings_read: { enabled: true, approval: "none" },
      stack_settings_read: { enabled: true, approval: "none" },
      inference_capabilities_read: { enabled: true, approval: "none" },
      model_profiles_read: { enabled: true, approval: "none" },
      inference_routes_read: { enabled: true, approval: "none" },
      file_roots_read: { enabled: true, approval: "none" },
      tool_limit_prepare: { enabled: true, approval: "signed" },
      connector_pin_prepare: { enabled: true, approval: "signed" },
      inference_route_prepare: { enabled: true, approval: "signed" },
      file_root_prepare: { enabled: true, approval: "signed" },
    })
  })

  it("registers no forbidden tool", () => {
    const names = registry.tools.map((tool) => tool.name)
    expect(
      names.filter((name) => FORBIDDEN_TOOLS.some((f) => f === name))
    ).toEqual([])
  })
})

describe("inference_routes_read", () => {
  it("returns the buckets and the kinds that run locally, and nothing else", async () => {
    const result = await createInferenceRoutesReadTool(routesReader()).run({})
    const expected = {
      buckets: ROUTES.buckets,
      local: [
        "ask.answer",
        "ask.settings",
        "ask.route",
        "ask.chat",
        "choice.resolve",
        "conversation.compact",
        "extraction.fields",
        "extraction.document_type",
        "propose.sensitivity",
        "reply.prepare",
        "voice.turn",
        "clean.names",
      ],
    }
    if (result.type !== "text") throw new Error("expected text")
    expect(result.data).toEqual(expected)
    expect(JSON.parse(result.text)).toEqual(expected)
  })

  it.each([[{}], [undefined]])("takes %j as no arguments", (args) => {
    const tool = createInferenceRoutesReadTool(routesReader())
    expect(tool.parse(args)).toEqual({ ok: true, value: {} })
  })

  it("refuses arguments", () => {
    const tool = createInferenceRoutesReadTool(routesReader())
    expect(tool.parse({ bucket: "cloud" })).toEqual({
      ok: false,
      reason: "takes no arguments",
    })
  })
})

describe("file_roots_read", () => {
  it("returns each folder's id, path and trash name, and not its device or inode", async () => {
    const result = await createFileRootsReadTool(rootsReader()).run({})
    const roots = [
      { id: "notes", path: "/Users/example/Notes", trashDir: ".eido-trash" },
    ]
    expect(result).toEqual({
      type: "text",
      text: JSON.stringify({ roots }),
      data: { roots },
    })
  })

  it("refuses arguments", () => {
    expect(createFileRootsReadTool(rootsReader()).parse([])).toEqual({
      ok: false,
      reason: "takes no arguments",
    })
  })
})

describe("movedRoutes", () => {
  it("moves a kind into a bucket and out of the bucket that had it", () => {
    expect(
      movedRoutes(
        {
          buckets: [
            ...ROUTES.buckets,
            { name: "spare", kinds: ["voice.turn"], provider: "local" },
          ],
        },
        { kind: "digest.summarize", bucket: "cloud" }
      )
    ).toEqual({
      ok: true,
      routes: {
        buckets: [
          {
            name: "cloud",
            kinds: ["ask.plan", "digest.summarize"],
            provider: { vendor: "anthropic", model: "test-model" },
          },
          {
            name: "device",
            kinds: ["propose.intents"],
            provider: "apple-on-device",
            escalateTo: ["local"],
          },
          { name: "spare", kinds: ["voice.turn"], provider: "local" },
        ],
      },
    })
  })

  it("moves a kind back to the local model", () => {
    const moved = movedRoutes(ROUTES, {
      kind: "propose.intents",
      bucket: null,
    })
    expect(moved.ok && moved.routes.buckets.map((b) => b.kinds)).toEqual([
      ["ask.plan"],
      ["digest.summarize"],
    ])
  })

  it("refuses an unknown bucket and names the buckets", () => {
    expect(movedRoutes(ROUTES, { kind: "ask.plan", bucket: "fast" })).toEqual({
      ok: false,
      reason: "no bucket is named fast; the buckets are cloud, device",
    })
  })

  it("refuses any bucket when there are none", () => {
    expect(
      movedRoutes({ buckets: [] }, { kind: "ask.plan", bucket: "cloud" })
    ).toEqual({
      ok: false,
      reason:
        "no bucket is named cloud; there are no buckets, so every kind runs locally",
    })
  })

  it("refuses to empty a bucket", () => {
    expect(movedRoutes(ROUTES, { kind: "ask.plan", bucket: null })).toEqual({
      ok: false,
      reason: "bucket cloud would take no kinds; remove it on the routing page",
    })
  })

  it("refuses a ninth kind in one bucket", () => {
    const full: GateInferenceRoutes = {
      buckets: [
        {
          name: "cloud",
          kinds: [
            "ask.plan",
            "ask.answer",
            "conversation.compact",
            "digest.summarize",
            "extraction.fields",
            "extraction.document_type",
            "propose.intents",
            "propose.sensitivity",
          ],
          provider: "local",
        },
      ],
    }
    expect(movedRoutes(full, { kind: "voice.turn", bucket: "cloud" })).toEqual({
      ok: false,
      reason: "bucket cloud already takes 8 kinds",
    })
  })
})

describe("inference_route_prepare", () => {
  const tool = createInferenceRoutePrepareTool(routesReader())

  it("proposes the moved list as a signed inference-routes ceremony", async () => {
    const result = await tool.run({ kind: "propose.intents", bucket: null })
    expect(result).toEqual({
      type: "proposal",
      summary:
        "Run propose.intents on the local model. Sign on the phone to apply.",
      proposal: {
        what: "inference route for propose.intents",
        from: "bucket device",
        to: "local model",
        ceremony: {
          purpose: "policy.set",
          target: "inference-routes",
          route: "/inference/routes/prepare",
          payload: {
            buckets: [
              ROUTES.buckets[0],
              { ...ROUTES.buckets[1], kinds: ["digest.summarize"] },
            ],
          },
          replaces: payloadHash(ROUTES),
        },
      },
    })
  })

  it("says when the kind already runs there", async () => {
    expect(await tool.run({ kind: "ask.plan", bucket: "cloud" })).toEqual({
      type: "text",
      text: "ask.plan already runs on the bucket cloud",
    })
    expect(await tool.run({ kind: "voice.turn", bucket: null })).toEqual({
      type: "text",
      text: "voice.turn already runs on the local model",
    })
  })

  it("returns the refusal as text, with no proposal", async () => {
    expect(await tool.run({ kind: "voice.turn", bucket: "fast" })).toEqual({
      type: "text",
      text: "no bucket is named fast; the buckets are cloud, device",
    })
  })

  it.each([
    [{ kind: "ask.plan", bucket: "cloud" }, true],
    [{ kind: "ask.plan", bucket: null }, true],
    [{ kind: "money.move", bucket: "cloud" }, false],
    [{ kind: "ask.plan" }, false],
    [{ kind: "ask.plan", bucket: "" }, false],
    [{ kind: "ask.plan", bucket: "x".repeat(65) }, false],
    [{ kind: "ask.plan", bucket: "cloud", provider: "local" }, false],
    ["ask.plan", false],
  ])("parses %j: %s", (args, ok) => {
    expect(tool.parse(args).ok).toBe(ok)
  })
})

describe("file_root_prepare", () => {
  const tool = createFileRootPrepareTool(rootsReader())

  it("proposes the list with the new folder, giving it the default trash name", async () => {
    const parsed = tool.parse({
      action: "add",
      id: "projects",
      path: "/Users/example/Projects",
    })
    if (!parsed.ok) throw new Error(parsed.reason)
    expect(await tool.run(parsed.value)).toEqual({
      type: "proposal",
      summary:
        "Allow /Users/example/Projects as projects. Review and sign on the phone to apply.",
      proposal: {
        what: "allowed folder projects",
        from: "not allowed",
        to: "/Users/example/Projects",
        ceremony: {
          purpose: "policy.set",
          target: "file-roots",
          route: "/file-roots/prepare",
          payload: {
            roots: [
              {
                id: "notes",
                path: "/Users/example/Notes",
                trashDir: ".eido-trash",
              },
              {
                id: "projects",
                path: "/Users/example/Projects",
                trashDir: ".eido-trash",
              },
            ],
          },
        },
      },
    })
  })

  it("proposes the list without a removed folder", async () => {
    expect(await tool.run({ action: "remove", id: "notes" })).toEqual({
      type: "proposal",
      summary:
        "Stop allowing /Users/example/Notes. Review and sign on the phone to apply.",
      proposal: {
        what: "allowed folder notes",
        from: "/Users/example/Notes",
        to: "not allowed",
        ceremony: {
          purpose: "policy.set",
          target: "file-roots",
          route: "/file-roots/prepare",
          payload: { roots: [] },
        },
      },
    })
  })

  it("cuts a long path in the middle on the card, and keeps it whole in the payload", async () => {
    const long = `/Users/example/${"a".repeat(300)}/end`
    const result = await tool.run({
      action: "add",
      id: "deep",
      path: long,
      trashDir: ".trash",
    })
    if (result.type !== "proposal") throw new Error("expected a proposal")
    expect(result.proposal.to).toBe(`${long.slice(0, 100)}…${long.slice(-99)}`)
    expect(result.proposal.ceremony?.payload).toEqual({
      roots: [
        { id: "notes", path: "/Users/example/Notes", trashDir: ".eido-trash" },
        { id: "deep", path: long, trashDir: ".trash" },
      ],
    })
  })

  it("refuses an unknown id, a used id and a 33rd folder", async () => {
    expect(await tool.run({ action: "remove", id: "work" })).toEqual({
      type: "text",
      text: "no allowed folder has the id work",
    })
    expect(
      await tool.run({
        action: "add",
        id: "notes",
        path: "/tmp/x",
        trashDir: ".eido-trash",
      })
    ).toEqual({
      type: "text",
      text: "the id notes is already used by /Users/example/Notes",
    })
    const full = createFileRootPrepareTool(
      rootsReader({
        roots: Array.from({ length: 32 }, (_, index) => ({
          id: `r${String(index)}`,
          root: {
            path: `/Users/example/r${String(index)}`,
            dev: "1",
            ino: String(index),
            trashDir: ".eido-trash",
          },
        })),
      })
    )
    expect(
      await full.run({
        action: "add",
        id: "one-more",
        path: "/tmp/x",
        trashDir: ".eido-trash",
      })
    ).toEqual({ type: "text", text: "Eido allows at most 32 folders" })
  })

  it.each([
    [{ action: "remove", id: "notes" }, true],
    [{ action: "add", id: "a-1", path: "/x", trashDir: ".t_1" }, true],
    [{ action: "remove", id: "notes", path: "/x" }, false],
    [{ action: "rename", id: "notes" }, false],
    [{ action: "add", id: "Notes", path: "/x" }, false],
    [{ action: "add", id: "-a", path: "/x" }, false],
    [{ action: "add", id: "a" }, false],
    [{ action: "add", id: "a", path: "" }, false],
    [{ action: "add", id: "a", path: "/x", trashDir: "../up" }, false],
    [{ action: "add", id: "a", path: "/x", trashDir: "trash." }, false],
    [{ action: "add", id: "a", path: "/x", owner: "me" }, false],
    [null, false],
  ])("parses %j: %s", (args, ok) => {
    const parsed = tool.parse(args)
    expect(parsed.ok).toBe(ok)
    if (!parsed.ok)
      expect(parsed.reason).toBe(
        "needs action (add or remove) and id (lowercase letters, digits and dashes); add also needs path, and takes trashDir"
      )
  })
})
