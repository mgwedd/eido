import { afterEach, describe, expect, it, vi } from "vitest"
import { BridgeError } from "./bridge/errors"
import { payloadHash } from "./canonical"
import { bridgeProbe } from "./connector-connect"
import type { ConnectorProbe, ProbeOutcome } from "./connector-connect"
import {
  disableConnectorAfterAuthFailure,
  getConnectorHealth,
} from "./connector-health"
import { onConnectorStopped } from "./connector-stopped"
import { manifestHash } from "./connectors"
import type { GateRequest } from "./http"
import { prepareRepin } from "./repin"
import { controlHandler, dataPlaneHandler } from "./routes"
import { auditRows, MAIL_OPS, manifest, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

const NOW = new Date("2026-11-02T09:00:00.000Z")

function post(path: string): GateRequest {
  return {
    method: "POST",
    path,
    query: new URLSearchParams(),
    headers: {},
    body: () => Promise.resolve({ ok: true, text: "" }),
  }
}

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
})

function gate(): Setup {
  s = setup([manifest("gmail", MAIL_OPS), manifest("proton-mail", MAIL_OPS)])
  return s
}

async function connected(
  setUp: Setup,
  name: string,
  probes: Record<string, ConnectorProbe>,
  reviewed?: Record<string, unknown>
) {
  return controlHandler(
    () => ({
      db: setUp.db,
      policy: setUp.policy,
      probes,
      ...(reviewed === undefined
        ? {}
        : { reviewedManifest: (connector: string) => reviewed[connector] }),
    }),
    () => NOW
  )(post(`/connectors/${name}/connected`))
}

const always =
  (outcome: ProbeOutcome): ConnectorProbe =>
  () =>
    Promise.resolve(outcome)

function row(setUp: Setup, name: string) {
  return setUp.db
    .prepare(
      "SELECT enabled, health, consecutive_failures, last_error, next_attempt_at, probe_lease_id FROM connectors WHERE name = ?"
    )
    .get(name)
}

function setRow(setUp: Setup, name: string, sql: string): void {
  setUp.db.prepare(`UPDATE connectors SET ${sql} WHERE name = ?`).run(name)
}

describe("POST /connectors/{name}/connected", () => {
  it("pins a never-pinned connector from its reviewed manifest, unsigned, then connects it (#1218)", async () => {
    s = setup([])
    const setUp = s
    const gmail = manifest("gmail", MAIL_OPS)
    const reply = await connected(
      setUp,
      "gmail",
      { gmail: always("ok") },
      { gmail }
    )
    expect(reply).toEqual({
      status: 200,
      body: {
        connectors: [
          { name: "gmail", health: "healthy", consecutiveFailures: 0 },
        ],
      },
    })
    expect(row(setUp, "gmail")?.["enabled"]).toBe(1)
    expect(
      auditRows(setUp.db)
        .filter((r) => r.target === "gmail")
        .map((r) => [r.actor, r.action])
    ).toEqual([
      ["gate", "connector.pinned"],
      ["owner", "connector.connected"],
    ])
  })

  it("refuses an invalid reviewed manifest and leaves the connector off", async () => {
    s = setup([])
    const setUp = s
    const probe = vi.fn(always("ok"))
    const reply = await connected(
      setUp,
      "gmail",
      { gmail: probe },
      { gmail: manifest("drive", MAIL_OPS) }
    )
    expect(reply).toMatchObject({
      status: 422,
      body: { code: "invalid_request" },
    })
    expect(probe).not.toHaveBeenCalled()
    expect(row(setUp, "gmail")).toBeUndefined()
    expect(auditRows(setUp.db).filter((r) => r.target === "gmail")).toEqual([])
  })

  it("probes a connector and reports it healthy", async () => {
    const setUp = gate()
    const probe = vi.fn(always("ok"))
    const reply = await connected(setUp, "gmail", { gmail: probe })
    expect(probe).toHaveBeenCalledTimes(1)
    expect(reply).toEqual({
      status: 200,
      body: {
        connectors: [
          { name: "gmail", health: "healthy", consecutiveFailures: 0 },
        ],
      },
    })
  })

  it("does not push what the connect page answers: the refused credential it just checked", async () => {
    const setUp = gate()
    const stopped = vi.fn()
    onConnectorStopped(setUp.db, stopped)
    const reply = await connected(setUp, "gmail", {
      gmail: () => {
        // As the read probe does when Google refuses the grant itself.
        disableConnectorAfterAuthFailure(setUp.db, "gmail")
        // Another connector that stops meanwhile is still news.
        disableConnectorAfterAuthFailure(setUp.db, "proton-mail")
        return Promise.resolve("auth_failed")
      },
    })
    expect(reply).toMatchObject({
      body: { connectors: [{ name: "gmail", lastError: "auth_failed" }] },
    })
    expect(stopped).toHaveBeenCalledTimes(1)
    setRow(setUp, "gmail", "enabled = 1")
    disableConnectorAfterAuthFailure(setUp.db, "gmail")
    expect(stopped).toHaveBeenCalledTimes(2)
  })

  it("re-enables a connector whose credential was refused, once the new one works", async () => {
    const setUp = gate()
    setRow(
      setUp,
      "gmail",
      "enabled = 0, health = 'open', last_error = 'auth_failed', consecutive_failures = 4"
    )
    const reply = await connected(setUp, "gmail", { gmail: always("ok") })
    expect(reply.status).toBe(200)
    expect(row(setUp, "gmail")).toMatchObject({
      enabled: 1,
      health: "healthy",
      consecutive_failures: 0,
      last_error: null,
    })
    expect(auditRows(setUp.db).at(-1)).toMatchObject({
      actor: "owner",
      action: "connector.connected",
      target: "gmail",
      detail_hash: payloadHash({ outcome: "ok", reenabled: true }),
    })
  })

  it("lifts the backoff of a degraded connector and checks it now", async () => {
    const setUp = gate()
    setRow(
      setUp,
      "gmail",
      "health = 'degraded', consecutive_failures = 1, last_error = 'timeout', next_attempt_at = '2026-11-02T10:00:00.000Z'"
    )
    await connected(setUp, "gmail", { gmail: always("ok") })
    expect(row(setUp, "gmail")).toMatchObject({
      health: "healthy",
      next_attempt_at: null,
    })
  })

  it("probes an open connector even while its half-open wait and an old lease stand", async () => {
    const setUp = gate()
    setRow(
      setUp,
      "gmail",
      `health = 'open', consecutive_failures = 3, last_error = 'unavailable',
       next_attempt_at = '2026-11-02T10:00:00.000Z',
       probe_started_at = '2026-11-02T08:59:59.000Z', probe_lease_id = 'old-lease'`
    )
    await connected(setUp, "gmail", { gmail: always("ok") })
    expect(row(setUp, "gmail")).toMatchObject({
      health: "healthy",
      probe_lease_id: null,
    })
  })

  it("disables the connector again when the new credential is refused", async () => {
    const setUp = gate()
    const reply = await connected(setUp, "proton-mail", {
      "proton-mail": always("auth_failed"),
    })
    expect(reply).toEqual({
      status: 200,
      body: {
        connectors: [
          {
            name: "proton-mail",
            health: "open",
            consecutiveFailures: 0,
            lastError: "auth_failed",
          },
        ],
      },
    })
    expect(row(setUp, "proton-mail")?.["enabled"]).toBe(0)
    expect(auditRows(setUp.db).at(-1)).toMatchObject({
      action: "connector.connected",
      detail_hash: payloadHash({ outcome: "auth_failed", reenabled: false }),
    })
  })

  it("records an unreachable upstream as a health failure with backoff", async () => {
    const setUp = gate()
    await connected(setUp, "gmail", { gmail: always("handshake_failed") })
    expect(row(setUp, "gmail")).toMatchObject({
      enabled: 1,
      health: "degraded",
      consecutive_failures: 1,
      last_error: "handshake_failed",
    })
  })

  it("marks a connector whose Mac process is not answering without counting a breaker failure", async () => {
    const setUp = gate()
    setRow(
      setUp,
      "gmail",
      "health = 'degraded', consecutive_failures = 1, last_error = 'timeout'"
    )
    await connected(setUp, "gmail", { gmail: always("session_unavailable") })
    expect(row(setUp, "gmail")).toMatchObject({
      health: "degraded",
      consecutive_failures: 1,
      last_error: "session_unavailable",
      probe_lease_id: null,
    })
  })

  it("treats a probe that throws as unavailable", async () => {
    const setUp = gate()
    await connected(setUp, "gmail", {
      gmail: () => Promise.reject(new Error("boom")),
    })
    expect(row(setUp, "gmail")).toMatchObject({
      health: "degraded",
      last_error: "unavailable",
    })
  })

  it("keeps a connector disabled for manifest drift disabled", async () => {
    const setUp = gate()
    setRow(
      setUp,
      "gmail",
      `enabled = 0, health = 'open', last_error = 'auth_failed', drift_json = '{"added":["x"],"removed":[]}'`
    )
    const probe = vi.fn(always("ok"))
    const reply = await connected(setUp, "gmail", { gmail: probe })
    expect(reply).toMatchObject({ status: 403, body: { code: "forbidden" } })
    expect(probe).not.toHaveBeenCalled()
    expect(row(setUp, "gmail")?.["enabled"]).toBe(0)
  })

  it("sends a failing connector with an older pin to re-review, without changing the pin", async () => {
    const setUp = gate()
    const newer = manifest("gmail", MAIL_OPS)
    newer.version += 1
    const stored = () =>
      setUp.db
        .prepare(
          "SELECT enabled, drift_json, manifest_hash FROM connectors WHERE name = 'gmail'"
        )
        .get()
    const pinned = stored()?.["manifest_hash"]
    const reply = await connected(
      setUp,
      "gmail",
      { gmail: always("unavailable") },
      { gmail: newer }
    )
    expect(reply).toMatchObject({ status: 403, body: { code: "forbidden" } })
    expect(stored()).toEqual({
      enabled: 0,
      drift_json: `{"added":[],"manifestHash":"${manifestHash(newer)}","removed":[]}`,
      manifest_hash: pinned,
    })
    expect(auditRows(setUp.db).at(-1)).toMatchObject({
      actor: "gate",
      action: "connector.disabled_outdated",
      target: "gmail",
    })
    expect(
      prepareRepin(setUp.db, "gmail", newer, {
        manifestHash: manifestHash(newer),
      }).ok
    ).toBe(true)
  })

  it.each([
    ["works on its older pin", "ok", 1, 1],
    ["had its credential refused", "auth_failed", 1, 0],
    ["fails on the current manifest", "unavailable", 0, 1],
  ] as const)(
    "asks for no re-review when the connector %s",
    async (_case, outcome, ahead, enabled) => {
      const setUp = gate()
      const reviewed = manifest("gmail", MAIL_OPS)
      reviewed.version += ahead
      const reply = await connected(
        setUp,
        "gmail",
        { gmail: always(outcome) },
        { gmail: reviewed }
      )
      expect(reply.status).toBe(200)
      expect(
        setUp.db
          .prepare(
            "SELECT enabled, drift_json FROM connectors WHERE name = 'gmail'"
          )
          .get()
      ).toEqual({ enabled, drift_json: null })
    }
  )

  it("keeps a connector disabled for a missing signed pin disabled", async () => {
    const setUp = gate()
    setRow(setUp, "gmail", "enabled = 0")
    const reply = await connected(setUp, "gmail", { gmail: always("ok") })
    expect(reply).toMatchObject({ status: 403, body: { code: "forbidden" } })
  })

  it("refuses a connector that is not pinned", async () => {
    const setUp = gate()
    const reply = await connected(setUp, "drive", { drive: always("ok") })
    expect(reply).toMatchObject({ status: 404, body: { code: "not_found" } })
  })

  it("refuses a connector the gate has no probe for, and changes nothing", async () => {
    const setUp = gate()
    setRow(setUp, "gmail", "enabled = 0, last_error = 'auth_failed'")
    const before = auditRows(setUp.db).length
    const reply = await connected(setUp, "gmail", {})
    expect(reply).toMatchObject({ status: 503, body: { code: "unavailable" } })
    expect(row(setUp, "gmail")?.["enabled"]).toBe(0)
    expect(auditRows(setUp.db)).toHaveLength(before)
  })

  it("is not served on the data plane", async () => {
    const setUp = gate()
    const reply = await dataPlaneHandler(() => ({
      db: setUp.db,
      policy: setUp.policy,
      probes: { gmail: always("ok") },
    }))(post("/connectors/gmail/connected"))
    expect(reply.status).toBe(404)
    expect(getConnectorHealth(setUp.db)[0]?.health).toBe("healthy")
    expect(
      auditRows(setUp.db).some(
        (entry) => entry.action === "connector.connected"
      )
    ).toBe(false)
  })
})

describe("bridgeProbe", () => {
  const failing = (error: Error) =>
    bridgeProbe({ listFolders: () => Promise.reject(error) })

  it("is ok when Bridge lists the folders", async () => {
    expect(
      await bridgeProbe({ listFolders: () => Promise.resolve(["INBOX"]) })()
    ).toBe("ok")
  })

  it("passes Bridge's auth and handshake failures through", async () => {
    expect(await failing(new BridgeError("auth_failed", "no"))()).toBe(
      "auth_failed"
    )
    expect(await failing(new BridgeError("handshake_failed", "no"))()).toBe(
      "handshake_failed"
    )
  })

  it("reports anything else as unavailable", async () => {
    expect(await failing(new BridgeError("bridge_error", "no"))()).toBe(
      "unavailable"
    )
    expect(await failing(new Error("socket"))()).toBe("unavailable")
  })
})
