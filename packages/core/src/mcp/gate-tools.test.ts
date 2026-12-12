import { createSettingsClient, type SettingsClient } from "@eido/gate"
import type {
  GateInferenceCapabilities,
  GateSettingsModels,
  GateSettingsStack,
  GateSettingsTools,
  GateSettingsView,
} from "@eido/schemas"
import { createServer, type ServerResponse } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createMcpClient, McpError } from "./client"
import {
  createGateSettingsToolkit,
  type FileRootsReader,
  type InferenceRoutesReader,
} from "./index"

let root: string

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "eido-gate-tools-"))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const VIEW: GateSettingsView = {
  connectors: [
    { name: "mail", enabled: true, health: "healthy" },
    {
      name: "notes",
      enabled: false,
      health: "degraded",
      drift: { added: ["notes_share"], removed: [] },
    },
  ],
  permissions: {
    tiers: [{ kind: "email.send", default: "approval", tier: "approval" }],
    forbiddenKinds: ["money.move"],
  },
  devices: [
    { kind: "passkey", createdAt: "2026-01-02T03:04:05.000Z", revoked: false },
  ],
  pushSubscriptions: 2,
  tools: { tools: [] },
}

// The gate lists the reviewed manifests of connectors it has never pinned, by tool names only.
const UNPINNED_VIEW: GateSettingsView = {
  ...VIEW,
  unpinned: [
    { name: "gmail", operations: ["save_draft", "send"] },
    { name: "drive", operations: ["create_file"] },
  ],
}

const STACK: GateSettingsStack = {
  file: true,
  settings: [
    { key: "EIDO_CORE_PORT", set: true, value: "8787" },
    { key: "EIDO_TAILNET_HOST", set: true },
    { key: "EIDO_BRIDGE_USERNAME", set: false },
  ],
}

const MODELS: GateSettingsModels = {
  active: "default",
  profiles: [
    {
      id: "default",
      model: "Example-Model-8B",
      quantization: "Q4_K_M",
      sizeBytes: 4_900_000_000,
      disk: "present",
      verified: true,
      origin: "lock",
      isDefault: true,
    },
    {
      id: "mine",
      sizeBytes: 2_100_000_000,
      disk: "missing",
      verified: false,
      origin: "user",
      isDefault: false,
    },
  ],
}

const CAPABILITIES: GateInferenceCapabilities = {
  remoteEligibleKinds: ["digest.summarize"],
  vendors: ["anthropic", "openai"],
  keys: [
    { vendor: "anthropic", set: true },
    { vendor: "openai", set: false },
  ],
  maxBuckets: 8,
  maxEscalationSteps: 3,
}

interface FakeGate {
  client: SettingsClient
  inference: InferenceRoutesReader
  files: FileRootsReader
  calls: string[]
  audit: unknown[]
}

/** An in-memory gate data plane: records every call, and holds the signed limits it is given. */
function fakeGate(
  options: {
    tools?: GateSettingsTools
    toolsFail?: boolean
    auditFails?: boolean
    view?: GateSettingsView
  } = {}
): FakeGate {
  const calls: string[] = []
  const audit: unknown[] = []
  let seq = 0
  return {
    calls,
    audit,
    inference: {
      routes: () => {
        calls.push("routes")
        return Promise.resolve({ buckets: [] })
      },
    },
    files: {
      roots: () => {
        calls.push("roots")
        return Promise.resolve({ roots: [] })
      },
    },
    client: {
      view: () => {
        calls.push("view")
        return Promise.resolve(options.view ?? VIEW)
      },
      tools: () => {
        calls.push("tools")
        return options.toolsFail === true
          ? Promise.reject(new Error("gate down"))
          : Promise.resolve(options.tools ?? { tools: [] })
      },
      stack: () => {
        calls.push("stack")
        // A gate that leaked: a field the schema forbids, which the tool must not pass on.
        return Promise.resolve({
          ...structuredClone(STACK),
          path: "/Users/example/PLANTED-stack-path",
        })
      },
      inferenceCapabilities: () => {
        calls.push("capabilities")
        // A gate that leaked: a field the schema forbids, which the tool must not pass on.
        return Promise.resolve({
          ...structuredClone(CAPABILITIES),
          apiKey: "PLANTED-vendor-key",
        })
      },
      models: () => {
        calls.push("models")
        return Promise.resolve({
          ...structuredClone(MODELS),
          path: "/Users/example/PLANTED-model-path",
        })
      },
      recordToolCall: (entry) => {
        calls.push("recordToolCall")
        if (options.auditFails === true)
          return Promise.reject(new Error("audit down"))
        audit.push(entry)
        return Promise.resolve({ seq: ++seq })
      },
    },
  }
}

function connect(gate: FakeGate, fenced = false) {
  const { server } = createGateSettingsToolkit({
    docsRoot: root,
    gate: gate.client,
    inference: gate.inference,
    files: gate.files,
    posture: () => ({ fenced }),
  })
  return createMcpClient((message) => server.handle(message))
}

describe("gate settings toolkit", () => {
  it("prepares a signed tool-limit ceremony and only reads the gate", async () => {
    const gate = fakeGate({
      tools: { tools: [{ name: "docs", enabled: false, approval: "none" }] },
    })
    const client = connect(gate)
    const result = await client.callTool("tool_limit_prepare", {
      tool: "connector_pin_prepare",
      enabled: false,
      approval: "signed",
    })
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toBe(
      "Set connector_pin_prepare to disabled, approval signed. Sign on the phone to apply."
    )
    expect(result.structuredContent).toEqual({
      proposal: {
        what: "tool connector_pin_prepare",
        from: "enabled, approval signed",
        to: "disabled, approval signed",
        ceremony: {
          purpose: "policy.set",
          target: "settings-tools",
          route: "/permissions/tools/prepare",
          payload: {
            tools: [
              { name: "docs", enabled: false, approval: "none" },
              {
                name: "connector_pin_prepare",
                enabled: false,
                approval: "signed",
              },
            ],
          },
        },
      },
    })
    // Config read for the call, the tool's own read of the table, then the audit row. No prepare.
    expect(gate.calls).toEqual(["tools", "tools", "recordToolCall"])
  })

  it("refuses a forbidden tool name before reading anything", async () => {
    const gate = fakeGate()
    const result = await connect(gate).callTool("tool_limit_prepare", {
      tool: "money_move",
      enabled: true,
      approval: "signed",
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "invalid arguments: that capability is never offered",
        },
      ],
      isError: true,
    })
    expect(gate.calls).toEqual(["tools", "recordToolCall"])
    expect(gate.audit).toMatchObject([
      { tool: "tool_limit_prepare", outcome: "invalid" },
    ])
  })

  it("refuses an unknown tool name", async () => {
    const result = await connect(fakeGate()).callTool("tool_limit_prepare", {
      tool: "calendar_wipe",
      enabled: true,
      approval: "signed",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: no tool has that name"
    )
  })

  it("refuses an approval weaker than the tool's kind ships with", async () => {
    const result = await connect(fakeGate()).callTool("tool_limit_prepare", {
      tool: "connector_pin_prepare",
      enabled: true,
      approval: "step-up",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: a signed-prepare tool needs at least approval signed"
    )
  })

  it("refuses arguments of the wrong shape", async () => {
    const result = await connect(fakeGate()).callTool("tool_limit_prepare", {
      tool: "docs",
      enabled: "no",
      approval: "none",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: needs tool (a tool name), enabled (true or false) and approval (none, step-up or signed)"
    )
  })

  it("proposes nothing when the limit is already set", async () => {
    const result = await connect(fakeGate()).callTool("tool_limit_prepare", {
      tool: "docs",
      enabled: true,
      approval: "none",
    })
    expect(result).toEqual({
      content: [
        { type: "text", text: "docs is already enabled, approval none" },
      ],
    })
  })

  it("writes audit rows with the tool, outcome and request id only", async () => {
    const gate = fakeGate()
    const client = connect(gate)
    await client.callTool("connector_pin_prepare", {
      connector: "secret-connector-name",
    })
    await client.callTool("settings_read", { area: "devices" })
    expect(gate.audit).toHaveLength(2)
    for (const row of gate.audit)
      expect(Object.keys(row as object).sort()).toEqual([
        "outcome",
        "requestId",
        "tool",
      ])
    expect(JSON.stringify(gate.audit)).not.toContain("secret-connector-name")
    expect(gate.audit).toMatchObject([
      { tool: "connector_pin_prepare", outcome: "ok" },
      { tool: "settings_read", outcome: "ok" },
    ])
  })

  it("fails the call when the gate does not write the audit row", async () => {
    const client = connect(fakeGate({ auditFails: true }))
    await expect(
      client.callTool("settings_read", { area: "push" })
    ).rejects.toEqual(new McpError(-32600, "audit failed"))
  })

  it("offers only the reads when the signed limits cannot be read", async () => {
    const tools = await connect(fakeGate({ toolsFail: true })).listTools()
    expect(tools.map((tool) => tool.name)).toEqual([
      "docs",
      "tools",
      "settings_read",
      "stack_settings_read",
      "inference_capabilities_read",
      "model_profiles_read",
      "inference_routes_read",
      "file_roots_read",
    ])
  })

  it("drops a tool the signed table turns off, and keeps the floor on approval", async () => {
    const gate = fakeGate({
      tools: {
        tools: [
          { name: "connector_pin_prepare", enabled: false, approval: "signed" },
          { name: "tool_limit_prepare", enabled: true, approval: "none" },
        ],
      },
    })
    const { server } = createGateSettingsToolkit({
      docsRoot: root,
      gate: gate.client,
      inference: gate.inference,
      files: gate.files,
      posture: () => ({ fenced: false }),
    })
    expect(
      (await server.status()).filter((tool) => tool.kind === "signed-prepare")
    ).toEqual([
      {
        name: "tool_limit_prepare",
        kind: "signed-prepare",
        enabled: true,
        approval: "signed",
        offered: true,
      },
      {
        name: "connector_pin_prepare",
        kind: "signed-prepare",
        enabled: false,
        approval: "signed",
        offered: false,
      },
      {
        name: "inference_route_prepare",
        kind: "signed-prepare",
        enabled: true,
        approval: "signed",
        offered: true,
      },
      {
        name: "file_root_prepare",
        kind: "signed-prepare",
        enabled: true,
        approval: "signed",
        offered: true,
      },
    ])
  })

  it("withholds the prepare tools in a fenced turn", async () => {
    const tools = await connect(fakeGate(), true).listTools()
    expect(tools.map((tool) => tool.name)).toEqual([
      "docs",
      "tools",
      "settings_read",
      "stack_settings_read",
      "inference_capabilities_read",
      "model_profiles_read",
      "inference_routes_read",
      "file_roots_read",
    ])
  })
})

describe("settings_read", () => {
  it("returns one area of the view", async () => {
    const client = connect(fakeGate())
    const push = await client.callTool("settings_read", { area: "push" })
    expect(push.structuredContent).toEqual({ pushSubscriptions: 2 })
    const permissions = await client.callTool("settings_read", {
      area: "permissions",
    })
    expect(permissions.content[0]?.text).toBe(
      '{"permissions":{"tiers":[{"kind":"email.send","default":"approval","tier":"approval"}],"forbiddenKinds":["money.move"]}}'
    )
  })

  it("refuses an area outside the list", async () => {
    const result = await connect(fakeGate()).callTool("settings_read", {
      area: "secrets",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: area must be one of connectors, permissions, devices, push, tools"
    )
  })
})

describe("stack_settings_read", () => {
  it("returns the file flag and each key with whether it is set, and nothing the gate added", async () => {
    const gate = fakeGate()
    const result = await connect(gate).callTool("stack_settings_read", {})
    expect(result.structuredContent).toEqual(STACK)
    expect(result.content[0]?.text).toBe(
      '{"file":true,"settings":[{"key":"EIDO_CORE_PORT","set":true,"value":"8787"},{"key":"EIDO_TAILNET_HOST","set":true},{"key":"EIDO_BRIDGE_USERNAME","set":false}]}'
    )
    expect(result.content[0]?.text).not.toContain("PLANTED")
    expect(gate.calls).toEqual(["tools", "stack", "recordToolCall"])
  })

  it("is a read: on with no approval, offered in a fenced turn, and absent from the prepare tools", async () => {
    const tools = await connect(fakeGate(), true).listTools()
    expect(tools.map((tool) => tool.name)).toContain("stack_settings_read")
    const status = await createGateSettingsToolkit({
      docsRoot: root,
      gate: fakeGate().client,
      inference: fakeGate().inference,
      files: fakeGate().files,
      posture: () => ({ fenced: true }),
    }).server.status()
    expect(status.find((tool) => tool.name === "stack_settings_read")).toEqual({
      name: "stack_settings_read",
      kind: "read",
      enabled: true,
      approval: "none",
      offered: true,
    })
  })

  it("refuses an argument", async () => {
    const gate = fakeGate()
    const result = await connect(gate).callTool("stack_settings_read", {
      key: "EIDO_CORE_PORT",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: takes no arguments"
    )
    expect(gate.calls).not.toContain("stack")
  })

  it("audits the tool and outcome only", async () => {
    const gate = fakeGate()
    await connect(gate).callTool("stack_settings_read", {})
    expect(gate.audit).toHaveLength(1)
    const [row] = gate.audit
    expect(Object.keys(row as object).sort()).toEqual([
      "outcome",
      "requestId",
      "tool",
    ])
    expect(row).toMatchObject({ tool: "stack_settings_read", outcome: "ok" })
    expect(JSON.stringify(gate.audit)).not.toContain("EIDO_")
  })
})

describe("model_profiles_read", () => {
  it("returns the active profile and each profile's id, size and disk check, and nothing the gate added", async () => {
    const gate = fakeGate()
    const result = await connect(gate).callTool("model_profiles_read", {})
    expect(result.structuredContent).toEqual(MODELS)
    expect(result.content[0]?.text).toBe(
      '{"active":"default","profiles":[{"id":"default","model":"Example-Model-8B","quantization":"Q4_K_M","sizeBytes":4900000000,"disk":"present","verified":true,"origin":"lock","isDefault":true},{"id":"mine","sizeBytes":2100000000,"disk":"missing","verified":false,"origin":"user","isDefault":false}]}'
    )
    expect(result.content[0]?.text).not.toContain("PLANTED")
    expect(gate.calls).toEqual(["tools", "models", "recordToolCall"])
  })

  it("is a read: on with no approval, offered in a fenced turn", async () => {
    const tools = await connect(fakeGate(), true).listTools()
    expect(tools.map((tool) => tool.name)).toContain("model_profiles_read")
    const status = await createGateSettingsToolkit({
      docsRoot: root,
      gate: fakeGate().client,
      inference: fakeGate().inference,
      files: fakeGate().files,
      posture: () => ({ fenced: true }),
    }).server.status()
    expect(status.find((tool) => tool.name === "model_profiles_read")).toEqual({
      name: "model_profiles_read",
      kind: "read",
      enabled: true,
      approval: "none",
      offered: true,
    })
  })

  it("refuses an argument", async () => {
    const gate = fakeGate()
    const result = await connect(gate).callTool("model_profiles_read", {
      id: "default",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: takes no arguments"
    )
    expect(gate.calls).not.toContain("models")
  })

  it("audits the tool and outcome only", async () => {
    const gate = fakeGate()
    await connect(gate).callTool("model_profiles_read", {})
    expect(gate.audit).toHaveLength(1)
    const [row] = gate.audit
    expect(Object.keys(row as object).sort()).toEqual([
      "outcome",
      "requestId",
      "tool",
    ])
    expect(row).toMatchObject({ tool: "model_profiles_read", outcome: "ok" })
    expect(JSON.stringify(gate.audit)).not.toContain("Example-Model")
  })
})

describe("inference_capabilities_read", () => {
  it("returns the kinds, vendors, key flags and limits, and nothing the gate added", async () => {
    const gate = fakeGate()
    const result = await connect(gate).callTool(
      "inference_capabilities_read",
      {}
    )
    expect(result.structuredContent).toEqual(CAPABILITIES)
    expect(result.content[0]?.text).toBe(
      '{"remoteEligibleKinds":["digest.summarize"],"vendors":["anthropic","openai"],"keys":[{"vendor":"anthropic","set":true},{"vendor":"openai","set":false}],"maxBuckets":8,"maxEscalationSteps":3}'
    )
    expect(result.content[0]?.text).not.toContain("PLANTED")
    expect(gate.calls).toEqual(["tools", "capabilities", "recordToolCall"])
  })

  it("is a read: on with no approval, offered in a fenced turn", async () => {
    const status = await createGateSettingsToolkit({
      docsRoot: root,
      gate: fakeGate().client,
      inference: fakeGate().inference,
      files: fakeGate().files,
      posture: () => ({ fenced: true }),
    }).server.status()
    expect(
      status.find((tool) => tool.name === "inference_capabilities_read")
    ).toEqual({
      name: "inference_capabilities_read",
      kind: "read",
      enabled: true,
      approval: "none",
      offered: true,
    })
  })

  it("refuses an argument", async () => {
    const gate = fakeGate()
    const result = await connect(gate).callTool("inference_capabilities_read", {
      vendor: "anthropic",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: takes no arguments"
    )
    expect(gate.calls).not.toContain("capabilities")
  })

  it("audits the tool and outcome only", async () => {
    const gate = fakeGate()
    await connect(gate).callTool("inference_capabilities_read", {})
    expect(gate.audit).toHaveLength(1)
    const [row] = gate.audit
    expect(Object.keys(row as object).sort()).toEqual([
      "outcome",
      "requestId",
      "tool",
    ])
    expect(row).toMatchObject({
      tool: "inference_capabilities_read",
      outcome: "ok",
    })
    expect(JSON.stringify(gate.audit)).not.toContain("anthropic")
  })
})

describe("connector_pin_prepare", () => {
  it("proposes the manifest.pin ceremony for a connector drift turned off", async () => {
    const result = await connect(fakeGate()).callTool("connector_pin_prepare", {
      connector: "notes",
    })
    expect(result.structuredContent).toEqual({
      proposal: {
        what: "connector notes manifest",
        from: "pinned manifest, connector off",
        to: "current manifest (1 added, 0 removed), connector on",
        ceremony: {
          purpose: "manifest.pin",
          target: "notes",
          route: "/connector-settings/notes/repin",
          payload: {},
        },
      },
    })
  })

  it("proposes the first pin of a reviewed manifest the gate lists, naming its tools", async () => {
    const result = await connect(fakeGate({ view: UNPINNED_VIEW })).callTool(
      "connector_pin_prepare",
      { connector: "gmail" }
    )
    expect(result.structuredContent).toEqual({
      proposal: {
        what: "connector gmail manifest",
        from: "not pinned",
        to: "reviewed manifest (2 tools), connector on",
        ceremony: {
          purpose: "manifest.pin",
          target: "gmail",
          route: "/connector-settings/gmail/pin",
          payload: { operations: ["save_draft", "send"] },
        },
      },
    })
  })

  it("refuses a connector or manifest the gate does not list", async () => {
    const gate = fakeGate({ view: UNPINNED_VIEW })
    for (const connector of ["slack", "../gmail", "gmail/pin"]) {
      const result = await connect(gate).callTool("connector_pin_prepare", {
        connector,
      })
      expect(result.structuredContent).toBeUndefined()
      expect(result.content[0]?.text).toBe(
        `no connector or reviewed manifest is named ${connector}`
      )
    }
  })

  it("lists the reviewed manifests not yet pinned with the connectors", async () => {
    const result = await connect(fakeGate({ view: UNPINNED_VIEW })).callTool(
      "settings_read",
      { area: "connectors" }
    )
    expect(result.structuredContent).toEqual({
      connectors: UNPINNED_VIEW.connectors,
      unpinned: UNPINNED_VIEW.unpinned,
    })
  })

  it("proposes nothing for a connector without drift", async () => {
    const result = await connect(fakeGate()).callTool("connector_pin_prepare", {
      connector: "mail",
    })
    expect(result.content[0]?.text).toBe("mail has no manifest drift to re-pin")
  })

  it("refuses an empty connector name", async () => {
    const result = await connect(fakeGate()).callTool("connector_pin_prepare", {
      connector: "",
    })
    expect(result.content[0]?.text).toBe(
      "invalid arguments: connector must be a connector name"
    )
  })
})

describe("connector_pin_prepare over the gate's socket", () => {
  it("proposes a first pin by reading the view and never calls a prepare, complete or decision route", async () => {
    const seen: string[] = []
    const answer = (route: string, res: ServerResponse) => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(body))
      }
      if (route === "GET /settings") return reply(200, UNPINNED_VIEW)
      if (route === "GET /settings/tools") return reply(200, { tools: [] })
      if (route === "POST /audit/tool-call") return reply(201, { seq: 1 })
      return reply(404, { code: "not_found", message: "no such route" })
    }
    const socketPath = path.join(root, "gate.sock")
    const server = createServer((req, res) => {
      const route = `${req.method ?? ""} ${req.url ?? ""}`
      seen.push(route)
      req.resume()
      req.on("end", () => answer(route, res))
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      const gate = fakeGate()
      const { server: toolkit } = createGateSettingsToolkit({
        docsRoot: root,
        gate: createSettingsClient({ socketPath }),
        inference: gate.inference,
        files: gate.files,
        posture: () => ({ fenced: false }),
      })
      const result = await createMcpClient((message) =>
        toolkit.handle(message)
      ).callTool("connector_pin_prepare", { connector: "gmail" })
      expect(result.structuredContent).toMatchObject({
        proposal: {
          ceremony: {
            purpose: "manifest.pin",
            route: "/connector-settings/gmail/pin",
          },
        },
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    expect(seen).toContain("GET /settings")
    for (const route of seen)
      expect([
        "GET /settings",
        "GET /settings/tools",
        "POST /audit/tool-call",
      ]).toContain(route)
  })
})
