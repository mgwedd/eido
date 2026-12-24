import {
  DEFAULT_ASSISTANT_SURFACES,
  validateGateAssistantAccessPrepared,
  validateGateAssistantAccessView,
} from "@eido/schemas"
import type { GateAssistantAccess } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { canonicalize, payloadHash } from "../canonical"
import type { GateRequest } from "../http"
import { controlAuthorization, setup, WEBAUTHN } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import {
  completeAssistantAccessRoute,
  getAssistantAccess,
  prepareAssistantAccessRoute,
} from "./access-routes"

const TABLE: GateAssistantAccess = {
  tools: [
    { name: "calendar_events", enabled: false },
    { name: "propose_things_todo", enabled: true, approval: "policy" },
  ],
}

function request(path: string, value?: unknown): GateRequest {
  return {
    method: "POST",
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

describe("GET /assistant/access", () => {
  it("lists every tool within the ceiling with its default, and nothing outside it", () => {
    const reply = getAssistantAccess({
      db: env.db,
      assistantSurfaces: ["status", "calendar"],
    })
    expect(reply.status).toBe(200)
    const view = validateGateAssistantAccessView(reply.body)
    if (!view.ok) throw new Error(view.errors.join("; "))
    expect(view.value.verified).toBe(true)
    const events = view.value.tools.find((t) => t.name === "calendar_events")
    expect(events).toMatchObject({
      group: "calendar",
      sensitivity: "low",
      enabled: true,
      defaultEnabled: true,
    })
    expect(
      view.value.tools.find((t) => t.name === "things_list")
    ).toMatchObject({ enabled: false, defaultEnabled: false })
  })
})

describe("the access ceremony", () => {
  it("prepares the exact table, then stores it only with a signature over it", async () => {
    const prepared = await prepareAssistantAccessRoute(
      request("/assistant/access/prepare", TABLE),
      env
    )
    expect(prepared.status).toBe(200)
    const ceremony = validateGateAssistantAccessPrepared(prepared.body)
    if (!ceremony.ok) throw new Error(ceremony.errors.join("; "))
    expect(ceremony.value).toMatchObject({
      purpose: "policy.set",
      target: "assistant-access",
      payloadHash: payloadHash(TABLE),
      table: TABLE,
    })
    const auth = controlAuthorization(env.db, {
      ...ceremony.value,
      payload: canonicalize(ceremony.value.table),
    })
    const complete = (authorization: unknown) =>
      completeAssistantAccessRoute(
        request("/assistant/access/complete", { table: TABLE, authorization }),
        { db: env.db, webAuthn: WEBAUTHN }
      )
    expect((await complete({ id: ceremony.value.id })).status).toBe(400)
    expect(
      (
        await completeAssistantAccessRoute(
          request("/assistant/access/complete", {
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
    const view = validateGateAssistantAccessView(
      getAssistantAccess({ db: env.db, assistantSurfaces: ["calendar"] }).body
    )
    if (!view.ok) throw new Error(view.errors.join("; "))
    expect(view.value.table).toEqual(TABLE)
    expect(
      view.value.tools.find((t) => t.name === "calendar_events")?.enabled
    ).toBe(false)
  })

  it("shows before a relay is set what will hold once it is", async () => {
    // Asked first in the setup: a list that reads all off would be signed all off.
    const enabled = (body: unknown) => {
      const view = validateGateAssistantAccessView(body)
      if (!view.ok) throw new Error(view.errors.join("; "))
      return view.value.tools.flatMap((t) => (t.enabled ? [t.name] : []))
    }
    const linked = enabled(
      getAssistantAccess({
        db: env.db,
        assistantSurfaces: DEFAULT_ASSISTANT_SURFACES,
      }).body
    )
    expect(linked).toContain("calendar_events")
    expect(enabled(getAssistantAccess({ db: env.db }).body)).toEqual(linked)
  })

  it("refuses to prepare a tool the gate does not offer", async () => {
    const reply = await prepareAssistantAccessRoute(
      request("/assistant/access/prepare", {
        tools: [{ name: "send_mail", enabled: true }],
      }),
      env
    )
    expect(reply).toEqual({
      status: 400,
      body: {
        code: "invalid_request",
        message:
          "invalid assistant access: eido offers no tool named send_mail",
      },
    })
  })
})
