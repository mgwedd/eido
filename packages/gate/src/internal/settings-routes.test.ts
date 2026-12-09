import {
  validateGateSettingsToolsPrepared,
  validateGateSettingsView,
} from "@eido/schemas"
import type { GateSettingsTools } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { canonicalize, payloadHash } from "./canonical"
import { recordConnectorAccountEmail } from "./connector-health"
import {
  controlAuthorization,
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

describe("GET /settings/tools", () => {
  it("serves the empty table before any is signed", async () => {
    const reply = await settingsDataRoute(
      request("GET", "/settings/tools"),
      env
    )
    expect(reply).toEqual({ status: 200, body: { tools: [] } })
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
