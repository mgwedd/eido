import {
  ASSISTANT_SURFACES,
  isForbiddenSettingsTool,
  isSettingsProposalRoute,
} from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { GateRequest } from "../http"
import { PHONE_ROUTES } from "../phone-routes"
import type { PhoneRoute } from "../phone-routes"
import { dataPlaneHandler } from "../routes"
import { runningGate, startGate, stopGate } from "../runtime"
import { auditRows, setup, signedAccess, WEBAUTHN } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createAssistantServer } from "./mcp"
import { contextOf, workOf } from "./rules.test-support"
import { offeredTools } from "./tools"

// Whatever the owner's session can do in eido (ADR 0009, ADR 0023) stays with the owner's session.
// The list is the phone listener's own table, so a new route is covered the day it is added.

let s: Setup
beforeEach(() => {
  s = setup()
  startGate(s.db, s.options, WEBAUTHN)
  // As much as any rules can give.
  signedAccess(s.db, { dial: 5 })
})
afterEach(() => {
  stopGate()
  s.cleanup()
})

/** Every route that needs the owner's session, or more than that. */
const OWNER_ROUTES: readonly PhoneRoute[] = PHONE_ROUTES.filter(
  (route) => route.tier !== "public"
)
/** Those that say who gets what, or that govern passkeys or eido itself. */
const CONTROL_ROUTES = OWNER_ROUTES.filter(({ path }) =>
  /^\/(?:access|control|passkeys?|auth|admin|setup|update|approvals|intents\/(?:tap|:id\/tap))(?:\/|$)/.test(
    path
  )
)

const at = ({ path }: PhoneRoute) => path.replace(":id", "one")
/** What a tool for a route would be called. */
const toolName = (route: PhoneRoute): string =>
  route.path
    .split("/")
    .filter((part) => part !== "" && part !== ":id")
    .join("_")
    .replaceAll("-", "_")

/** Every row but the audit rows a refusal itself writes. */
const kept = (db: DatabaseSync): string =>
  JSON.stringify(
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'audit_log' ORDER BY name"
      )
      .all()
      .map(({ name }) => db.prepare(`SELECT * FROM "${String(name)}"`).all())
  )

function assistant() {
  const context = contextOf(s, {
    work: workOf(() => Promise.reject(new Error("nothing to answer"))),
  })
  return createAssistantServer({
    offers: () => offeredTools(s.db, ASSISTANT_SURFACES, context),
    context: () => context,
  })
}

describe("what the owner's session can do", () => {
  it("lists the routes this file is about", () => {
    expect(CONTROL_ROUTES.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "/access/prepare/tools",
        "/access/complete",
        "/access/close",
        "/control/narrow",
        "/passkeys/revoke",
        "/admin/stack/stop",
        "/admin/login-item",
        "/setup/repairs",
        "/update/complete",
        "/intents/tap",
      ])
    )
  })

  it("invariant: no route of the owner's session is a method or a tool of the remote assistant", async () => {
    const server = assistant()
    const before = kept(s.db)
    const rows = auditRows(s.db).length
    let id = 0
    const refused = async (method: string, params?: unknown) => {
      id += 1
      const reply = await server.handle({ jsonrpc: "2.0", id, method, params })
      expect(reply, `${method} ${JSON.stringify(params)}`).toHaveProperty(
        "error"
      )
    }
    for (const route of OWNER_ROUTES) {
      const path = at(route)
      for (const method of [path, path.slice(1), `${route.method} ${path}`])
        await refused(method, {})
      for (const name of [toolName(route), path, path.slice(1)])
        await refused("tools/call", { name, arguments: {} })
    }
    expect(kept(s.db)).toBe(before)
    expect(auditRows(s.db)).toHaveLength(rows)
  })

  it("invariant: no route that changes something for the owner answers the data plane", async () => {
    const handler = dataPlaneHandler(runningGate)
    const before = kept(s.db)
    for (const route of OWNER_ROUTES.filter(
      ({ method }) => method === "POST"
    )) {
      const request: GateRequest = {
        method: route.method,
        path: at(route),
        query: new URLSearchParams(),
        headers: {},
        body: () => Promise.resolve({ ok: true, text: "{}" }),
      }
      expect([route.path, (await handler(request)).status]).toEqual([
        route.path,
        404,
      ])
    }
    expect(kept(s.db)).toBe(before)
  })

  it("invariant: no settings tool may be named after the rules, a passkey, an approval or the control of eido", () => {
    for (const route of CONTROL_ROUTES) {
      const name = toolName(route)
      for (const variant of [name, `${name}_prepare`, `set_${name}`])
        expect([variant, isForbiddenSettingsTool(variant)]).toEqual([
          variant,
          true,
        ])
      expect([route.path, isSettingsProposalRoute(at(route))]).toEqual([
        route.path,
        false,
      ])
    }
  })
})
