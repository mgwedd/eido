import {
  validateGateSettingsModels,
  validateGateSettingsStack,
  validateGateSettingsToolsPrepared,
  validateGateSettingsView,
} from "@eido/schemas"
import type {
  GateSettingsTools,
  StackModelList,
  StackSettings,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { canonicalize, payloadHash } from "./canonical"
import { recordConnectorAccountEmail } from "./connector-health"
import {
  controlAuthorization,
  FILE_OPS,
  MAIL_OPS,
  manifest,
  WEBAUTHN,
  auditRows,
  setup,
} from "./test-fixtures"
import type { Setup } from "./test-fixtures"
import type { GateRequest } from "./http"
import {
  completeSettingsToolsRoute,
  prepareSettingsToolsRoute,
  settingsDataRoute,
} from "./settings-routes"
import { prepareSettingsTools, setSettingsTools } from "./settings-tools"
import {
  SupervisorRequestError,
  SupervisorUnavailableError,
} from "./supervisor-client"
import type { SupervisorClient } from "./supervisor-client"

const TABLE: GateSettingsTools = {
  tools: [{ name: "file_roots_prepare", enabled: false, approval: "signed" }],
}
const REQUEST_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"

function request(method: string, path: string, value?: unknown): GateRequest {
  return {
    method,
    path,
    query: new URLSearchParams(),
    headers: {},
    body: () => Promise.resolve({ ok: true, text: JSON.stringify(value) }),
  }
}

let env: Setup

beforeEach(() => {
  env = setup()
})

afterEach(() => {
  env.cleanup()
})

describe("GET /settings", () => {
  it("serves connectors, tiers, devices, push and tools with no account, error text or credential", async () => {
    recordConnectorAccountEmail(env.db, "mail", "someone@example.invalid")
    env.db
      .prepare("UPDATE connectors SET last_error = ? WHERE name = ?")
      .run("lorem-ipsum-error-text", "calendar")
    const auth = controlAuthorization(
      env.db,
      prepareSettingsTools(env.db, TABLE)
    )
    setSettingsTools(env.db, TABLE, auth)

    const reply = await settingsDataRoute(request("GET", "/settings"), env)
    expect(reply?.status).toBe(200)
    const view = validateGateSettingsView(reply?.body)
    if (!view.ok) throw new Error(view.errors.join("; "))
    expect(view.value.connectors.map((c) => c.name)).toEqual([
      "calendar",
      "files",
      "mail",
      "things",
    ])
    expect(view.value.devices).toEqual([
      expect.objectContaining({ kind: "passkey", revoked: false }),
    ])
    expect(view.value.pushSubscriptions).toBe(0)
    expect(view.value.tools).toEqual(TABLE)
    expect(
      view.value.permissions.tiers.find((row) => row.kind === "email.send")
    ).toEqual({ kind: "email.send", default: "approval", tier: "approval" })
    const text = JSON.stringify(reply?.body)
    expect(text).not.toContain("someone@example.invalid")
    expect(text).not.toContain("lorem-ipsum-error-text")
    expect(text).not.toContain(auth.credentialId)
    expect(text).not.toContain("fingerprint")
  })

  it("is 503 when the stored tool limits do not verify", async () => {
    const auth = controlAuthorization(
      env.db,
      prepareSettingsTools(env.db, TABLE)
    )
    setSettingsTools(env.db, TABLE, auth)
    const loose = { tools: [] }
    env.db
      .prepare(
        "UPDATE approved_settings_tools SET payload_json = ?, payload_hash = ?"
      )
      .run(canonicalize(loose), payloadHash(loose))
    for (const path of ["/settings", "/settings/tools"]) {
      const reply = await settingsDataRoute(request("GET", path), env)
      expect(reply).toEqual({
        status: 503,
        body: {
          code: "unavailable",
          message: "the tool limits cannot be verified",
        },
      })
    }
  })
})

describe("GET /settings: unpinned reviewed manifests (#1212)", () => {
  // The default setup pins mail, calendar, files and things; "gmail" has no row.
  const placed = (files: Record<string, unknown>) => ({
    ...env,
    reviewedManifests: () => Object.keys(files),
    reviewedManifest: (name: string) => files[name],
  })

  async function view(state: Parameters<typeof settingsDataRoute>[1]) {
    const reply = await settingsDataRoute(request("GET", "/settings"), state)
    expect(reply?.status).toBe(200)
    const checked = validateGateSettingsView(reply?.body)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return { value: checked.value, text: JSON.stringify(reply?.body) }
  }

  it("names a placed manifest of a never-pinned connector by its tool names, and nothing else of it", async () => {
    const planted = {
      ...manifest("gmail", MAIL_OPS),
      description: "PLANTED-description-text",
    }
    const { value, text } = await view(placed({ gmail: planted }))
    expect(value.unpinned).toEqual([
      {
        name: "gmail",
        operations: [
          "save_draft",
          "set_labels",
          "archive",
          "mark_read",
          "send",
          "reply",
          "forward",
          "trash",
          "restore_trash",
        ],
      },
    ])
    expect(text).not.toContain("PLANTED-description-text")
    expect(text).not.toContain("scopes")
    expect(text).not.toContain("gmail.example.com")
  })

  it("omits unpinned when no manifest is placed", async () => {
    const { value } = await view(env)
    expect(value).not.toHaveProperty("unpinned")
  })

  it("does not list a pinned name, an invalid manifest or one named otherwise", async () => {
    const { value } = await view(
      placed({
        files: manifest("files", FILE_OPS, 2),
        broken: null,
        renamed: manifest("other", MAIL_OPS),
      })
    )
    expect(value).not.toHaveProperty("unpinned")
  })

  it("lists nothing when the placed manifests cannot be read", async () => {
    const { value } = await view({
      ...env,
      reviewedManifests: () => {
        throw new Error("unreadable")
      },
    })
    expect(value).not.toHaveProperty("unpinned")
  })
})

describe("GET /settings/tools", () => {
  it("serves the empty table before any is signed", async () => {
    const reply = await settingsDataRoute(
      request("GET", "/settings/tools"),
      env
    )
    expect(reply).toEqual({ status: 200, body: { tools: [] } })
  })
})

const FILE_HASH = "a".repeat(64)

/** A supervisor whose only answer is `settings`; any other call fails the test. */
function supervisorWith(
  settings: () => Promise<StackSettings>
): SupervisorClient {
  const unexpected = () => Promise.reject(new Error("unexpected call"))
  return {
    doctor: unexpected,
    jobs: unexpected,
    start: unexpected,
    stop: unexpected,
    restart: unexpected,
    models: unexpected,
    useModel: unexpected,
    fetchModel: unexpected,
    settings,
    writeSettings: unexpected,
    loginItem: unexpected,
    setLoginItem: unexpected,
  }
}

describe("GET /settings/stack", () => {
  it("says which keys are set, shows only port, flag, count, time and word values, and copies nothing else", async () => {
    const supervisor = supervisorWith(() =>
      Promise.resolve({
        sha256: FILE_HASH,
        settings: {
          EIDO_EDGE_PORT: "8443",
          EIDO_GATE_SIMPLEFIN: "1",
          EIDO_STACK_PLANE: "split",
          EIDO_BRIDGE_TLS: "tls",
          EIDO_SIMPLEFIN_SYNC_TIME: "06:30",
          EIDO_DIGEST_SECTION_TOKENS: "400",
          // Planted values that must never leave the gate.
          EIDO_TAILNET_HOST: "tok-live-PLANTED-host.example.invalid",
          EIDO_GATE_VAULT_FILE: "/Users/planted/secret-vault.json",
          EIDO_BRIDGE_USERNAME: "planted-user@example.invalid",
          EIDO_REPLIES_CONFIG: '{"password":"PLANTED-json-secret"}',
          // A key that may show a value, holding something that is not that form.
          EIDO_CORE_PORT: "sk-live-PLANTED-port",
          EIDO_WEB_PORT: "65536",
        },
      })
    )
    const reply = await settingsDataRoute(request("GET", "/settings/stack"), {
      ...env,
      supervisor,
    })
    expect(reply?.status).toBe(200)
    const view = validateGateSettingsStack(reply?.body)
    if (!view.ok) throw new Error(view.errors.join("; "))
    const byKey = new Map(view.value.settings.map((row) => [row.key, row]))
    expect(view.value.file).toBe(true)
    expect(byKey.get("EIDO_EDGE_PORT")).toEqual({
      key: "EIDO_EDGE_PORT",
      set: true,
      value: "8443",
    })
    expect(byKey.get("EIDO_GATE_SIMPLEFIN")).toEqual({
      key: "EIDO_GATE_SIMPLEFIN",
      set: true,
      value: "1",
    })
    expect(byKey.get("EIDO_STACK_PLANE")).toEqual({
      key: "EIDO_STACK_PLANE",
      set: true,
      value: "split",
    })
    expect(byKey.get("EIDO_BRIDGE_TLS")).toEqual({
      key: "EIDO_BRIDGE_TLS",
      set: true,
      value: "tls",
    })
    expect(byKey.get("EIDO_SIMPLEFIN_SYNC_TIME")).toEqual({
      key: "EIDO_SIMPLEFIN_SYNC_TIME",
      set: true,
      value: "06:30",
    })
    expect(byKey.get("EIDO_DIGEST_SECTION_TOKENS")).toEqual({
      key: "EIDO_DIGEST_SECTION_TOKENS",
      set: true,
      value: "400",
    })
    // Set, but with no value: a host, a path, an address, a config object, and two port keys
    // whose value is not a port.
    for (const key of [
      "EIDO_TAILNET_HOST",
      "EIDO_GATE_VAULT_FILE",
      "EIDO_BRIDGE_USERNAME",
      "EIDO_REPLIES_CONFIG",
      "EIDO_CORE_PORT",
      "EIDO_WEB_PORT",
    ])
      expect(byKey.get(key)).toEqual({ key, set: true })
    expect(byKey.get("EIDO_DATA_DIR")).toEqual({
      key: "EIDO_DATA_DIR",
      set: false,
    })
    const text = JSON.stringify(reply?.body)
    for (const planted of [
      "PLANTED",
      "planted",
      "example.invalid",
      "secret-vault",
      "65536",
      FILE_HASH,
    ])
      expect(text).not.toContain(planted)
  })

  it("reports no file when the supervisor has none", async () => {
    const supervisor = supervisorWith(() =>
      Promise.resolve({ sha256: null, settings: {} })
    )
    const reply = await settingsDataRoute(request("GET", "/settings/stack"), {
      ...env,
      supervisor,
    })
    const view = validateGateSettingsStack(reply?.body)
    if (!view.ok) throw new Error(view.errors.join("; "))
    expect(view.value.file).toBe(false)
    expect(view.value.settings.every((row) => !row.set)).toBe(true)
  })

  it("is 503 outside the stack, where there is no supervisor", async () => {
    const reply = await settingsDataRoute(
      request("GET", "/settings/stack"),
      env
    )
    expect(reply).toEqual({
      status: 503,
      body: {
        code: "supervisor_unavailable",
        message: "the stack supervisor is not answering",
      },
    })
  })

  it.each([
    [
      new SupervisorUnavailableError("connect ECONNREFUSED /tmp/PLANTED.sock"),
      503,
    ],
    [
      new SupervisorRequestError(200, "bad_response", "PLANTED reply text"),
      502,
    ],
  ])(
    "answers a supervisor failure with its status and none of its text",
    async (error, status) => {
      const supervisor = supervisorWith(() => Promise.reject(error))
      const reply = await settingsDataRoute(request("GET", "/settings/stack"), {
        ...env,
        supervisor,
      })
      expect(reply?.status).toBe(status)
      expect(JSON.stringify(reply?.body)).not.toContain("PLANTED")
    }
  )
})

/** A supervisor whose only answer is `models`; any other call fails the test. */
function supervisorWithModels(
  models: () => Promise<StackModelList>
): SupervisorClient {
  return {
    ...supervisorWith(() => Promise.reject(new Error("unexpected call"))),
    models,
  }
}

describe("GET /settings/models", () => {
  it("serves each profile's id, size and disk check, names only a shipped model, and copies nothing else", async () => {
    const supervisor = supervisorWithModels(() =>
      Promise.resolve({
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
            // The owner's own file name: it must not leave the gate.
            model: "PLANTED-private-finetune",
            quantization: "Q8_0",
            sizeBytes: 2_100_000_000,
            disk: "wrong_size",
            verified: false,
            origin: "user",
            isDefault: false,
          },
        ],
      })
    )
    const reply = await settingsDataRoute(request("GET", "/settings/models"), {
      ...env,
      supervisor,
    })
    expect(reply).toEqual({
      status: 200,
      body: {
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
            quantization: "Q8_0",
            sizeBytes: 2_100_000_000,
            disk: "wrong_size",
            verified: false,
            origin: "user",
            isDefault: false,
          },
        ],
      },
    })
    expect(validateGateSettingsModels(reply?.body).ok).toBe(true)
    expect(JSON.stringify(reply?.body)).not.toContain("PLANTED")
  })

  it("is 503 outside the stack, where there is no supervisor", async () => {
    const reply = await settingsDataRoute(
      request("GET", "/settings/models"),
      env
    )
    expect(reply).toEqual({
      status: 503,
      body: {
        code: "supervisor_unavailable",
        message: "the stack supervisor is not answering",
      },
    })
  })

  it.each([
    [
      new SupervisorUnavailableError("connect ECONNREFUSED /tmp/PLANTED.sock"),
      503,
    ],
    [
      new SupervisorRequestError(200, "bad_response", "PLANTED reply text"),
      502,
    ],
  ])(
    "answers a supervisor failure with its status and none of its text",
    async (error, status) => {
      const supervisor = supervisorWithModels(() => Promise.reject(error))
      const reply = await settingsDataRoute(
        request("GET", "/settings/models"),
        { ...env, supervisor }
      )
      expect(reply?.status).toBe(status)
      expect(JSON.stringify(reply?.body)).not.toContain("PLANTED")
    }
  )
})

describe("GateSettingsModels schema", () => {
  const profile = {
    id: "default",
    model: "Example-Model-8B",
    quantization: "Q4_K_M",
    sizeBytes: 1,
    disk: "present",
    verified: true,
    origin: "lock",
    isDefault: true,
  }
  it.each([
    [
      "an extra field on the response",
      { active: "default", profiles: [], x: 1 },
    ],
    [
      "an extra field on a profile",
      { active: "default", profiles: [{ ...profile, path: "/Users/x" }] },
    ],
    [
      "a model that is a path",
      {
        active: "default",
        profiles: [{ ...profile, model: "/Users/x/m.gguf" }],
      },
    ],
    [
      "a quantization with a space",
      { active: "default", profiles: [{ ...profile, quantization: "Q4 K" }] },
    ],
    [
      "a disk state outside the list",
      { active: "default", profiles: [{ ...profile, disk: "corrupt" }] },
    ],
    [
      "an origin outside the list",
      { active: "default", profiles: [{ ...profile, origin: "remote" }] },
    ],
  ])("refuses %s", (_name, body) => {
    expect(validateGateSettingsModels(body).ok).toBe(false)
  })

  it("accepts a profile with neither model nor quantization", () => {
    const bare = {
      id: "default",
      sizeBytes: 1,
      disk: "present",
      verified: true,
      origin: "lock",
      isDefault: true,
    }
    expect(
      validateGateSettingsModels({ active: "default", profiles: [bare] }).ok
    ).toBe(true)
  })
})

describe("GateSettingsStack schema", () => {
  const row = { key: "EIDO_EDGE_PORT", set: true, value: "8443" }
  it.each([
    ["an extra field on the response", { file: true, settings: [], extra: 1 }],
    [
      "an extra field on a row",
      { file: true, settings: [{ ...row, path: "/Users/x" }] },
    ],
    [
      "a value that is not word-like",
      { file: true, settings: [{ ...row, value: "/Users/x/vault" }] },
    ],
    [
      "a value over 16 characters",
      { file: true, settings: [{ ...row, value: "a".repeat(17) }] },
    ],
    [
      "a key that is not an EIDO_ name",
      { file: true, settings: [{ ...row, key: "token" }] },
    ],
  ])("refuses %s", (_name, body) => {
    expect(validateGateSettingsStack(body).ok).toBe(false)
  })
})

describe("POST /audit/tool-call", () => {
  it("appends one data-plane row naming the tool and outcome, with only a hash for detail", async () => {
    const reply = await settingsDataRoute(
      request("POST", "/audit/tool-call", {
        tool: "file_roots_prepare",
        outcome: "proposed",
        requestId: REQUEST_ID,
      }),
      env
    )
    expect(reply?.status).toBe(201)
    const rows = auditRows(env.db)
    const last = rows[rows.length - 1]
    expect(reply?.body).toEqual({ seq: last?.seq })
    expect(last).toMatchObject({
      actor: "data-plane",
      action: "settings.tool_call.proposed",
      target: "file_roots_prepare",
      detail_hash: payloadHash({
        tool: "file_roots_prepare",
        outcome: "proposed",
        requestId: REQUEST_ID,
      }),
    })
    expect(JSON.stringify(rows)).not.toContain(REQUEST_ID)
  })

  it.each([
    ["an argument value", { args: { path: "/srv/private" } }],
    ["model text", { text: "lorem ipsum" }],
  ])("refuses a row carrying %s and writes nothing", async (_name, extra) => {
    const before = auditRows(env.db)
    const reply = await settingsDataRoute(
      request("POST", "/audit/tool-call", {
        tool: "docs",
        outcome: "ok",
        requestId: REQUEST_ID,
        ...extra,
      }),
      env
    )
    expect(reply?.status).toBe(400)
    expect(auditRows(env.db)).toEqual(before)
  })

  it("refuses an outcome outside the enum", async () => {
    const reply = await settingsDataRoute(
      request("POST", "/audit/tool-call", {
        tool: "docs",
        outcome: "applied",
        requestId: REQUEST_ID,
      }),
      env
    )
    expect(reply?.status).toBe(400)
  })

  it("leaves other paths to the next handler", async () => {
    expect(
      await settingsDataRoute(request("POST", "/settings"), env)
    ).toBeUndefined()
  })
})

describe("phone listener tool limit ceremony", () => {
  it("prepares the exact table, then stores it only with a signature over it", async () => {
    const prepared = await prepareSettingsToolsRoute(
      request("POST", "/permissions/tools/prepare", TABLE),
      env
    )
    expect(prepared.status).toBe(200)
    const ceremony = validateGateSettingsToolsPrepared(prepared.body)
    if (!ceremony.ok) throw new Error(ceremony.errors.join("; "))
    expect(ceremony.value).toMatchObject({
      purpose: "policy.set",
      target: "settings-tools",
      payloadHash: payloadHash(TABLE),
      table: TABLE,
    })
    // The phone signs the challenge fields the route returned.
    const auth = controlAuthorization(env.db, {
      ...ceremony.value,
      payload: canonicalize(ceremony.value.table),
    })
    const complete = (authorization: unknown, webAuthn = WEBAUTHN) =>
      completeSettingsToolsRoute(
        request("POST", "/permissions/tools/complete", {
          table: TABLE,
          authorization,
        }),
        { db: env.db, webAuthn }
      )
    expect((await complete({ id: ceremony.value.id })).status).toBe(400)
    expect(
      (
        await completeSettingsToolsRoute(
          request("POST", "/permissions/tools/complete", {
            table: TABLE,
            authorization: auth.request,
          }),
          { db: env.db }
        )
      ).status
    ).toBe(503)
    expect(await complete(auth.request)).toEqual({
      status: 200,
      body: { saved: true },
    })
    expect((await complete(auth.request)).status).toBe(409)
    expect(
      await settingsDataRoute(request("GET", "/settings/tools"), env)
    ).toEqual({ status: 200, body: TABLE })
  })

  it("refuses to prepare a table naming a forbidden tool and prepares nothing", async () => {
    const reply = await prepareSettingsToolsRoute(
      request("POST", "/permissions/tools/prepare", {
        tools: [{ name: "passkey_revoke", enabled: true, approval: "signed" }],
      }),
      env
    )
    expect(reply).toEqual({
      status: 400,
      body: {
        code: "invalid_request",
        message: "invalid tool limits: a tool that is never offered is named",
      },
    })
    expect(
      env.db
        .prepare(
          "SELECT COUNT(*) AS n FROM control_approvals WHERE target = 'settings-tools'"
        )
        .get()?.["n"]
    ).toBe(0)
  })

  it("refuses a completion whose table names a forbidden tool", async () => {
    const reply = await completeSettingsToolsRoute(
      request("POST", "/permissions/tools/complete", {
        table: {
          tools: [{ name: "money_move", enabled: true, approval: "signed" }],
        },
        authorization: controlAuthorization(
          env.db,
          prepareSettingsTools(env.db, TABLE)
        ).request,
      }),
      { db: env.db, webAuthn: WEBAUTHN }
    )
    expect(reply.status).toBe(400)
  })
})
