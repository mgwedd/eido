import { afterEach, describe, expect, it, vi } from "vitest"

import type { LogRow } from "@/lib/dev-panel/logs"
import { buildReport, REPORT_ROWS } from "@/lib/dev-panel/report"
import {
  controlText,
  healthSummary,
  loadPanel,
  outcomeText,
  passkeyText,
  readCore,
  readServer,
  readWeb,
  servePath,
} from "@/lib/dev-panel/panel"

import {
  emptyLogs,
  gateLog,
  noServer,
  populated,
  server,
  unreachable,
  webLog,
} from "./fixtures/dev-panel"

afterEach(() => {
  vi.unstubAllGlobals()
})

const clock =
  (...times: number[]) =>
  () =>
    times.shift() ?? 0
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })

describe("readWeb", () => {
  it("reports the healthz status and latency, or down", async () => {
    expect(
      await readWeb(
        () => Promise.resolve(new Response("ok", { status: 503 })),
        clock(1, 4)
      )
    ).toEqual({
      state: "up",
      status: 503,
      latencyMs: 3,
    })
    expect(
      await readWeb(() => Promise.reject(new TypeError("x")), clock(1, 2))
    ).toEqual({
      state: "down",
      latencyMs: 1,
    })
  })
})

describe("readCore", () => {
  it("redacts each last error and names a known refusal code", async () => {
    const result = await readCore(
      () =>
        Promise.resolve(
          json({
            connectors: [
              {
                name: "simplefin",
                health: "open",
                consecutiveFailures: 3,
                unavailable: "session_unavailable",
                lastError:
                  "egress 403 credential_missing for owner.private@example.test Bearer abc.def.ghi",
                nextAttemptAt: "2026-12-01T10:05:00.000Z",
              },
              { name: "gmail", health: "healthy", consecutiveFailures: 0 },
            ],
          })
        ),
      clock(0, 9)
    )
    if (result.kind !== "ok") throw new Error(result.kind)
    expect(result.latencyMs).toBe(9)
    const [simplefin, gmail] = result.connectors
    expect(simplefin).toMatchObject({
      name: "simplefin",
      health: "open",
      consecutiveFailures: 3,
      unavailable: true,
      reason: "credential_missing",
      nextAttemptAt: "2026-12-01T10:05:00.000Z",
    })
    expect(simplefin?.lastError).not.toContain("owner.private@example.test")
    expect(simplefin?.lastError).not.toContain("abc.def.ghi")
    expect(gmail).toMatchObject({
      unavailable: false,
      lastError: null,
      reason: null,
      nextAttemptAt: null,
    })
  })

  it("tells down, refused and off-schema answers apart", async () => {
    expect(
      (await readCore(() => Promise.reject(new TypeError("x")), clock())).kind
    ).toBe("down")
    expect(
      await readCore(
        () => Promise.resolve(json({ code: "x" }, 502)),
        clock(0, 2)
      )
    ).toEqual({
      kind: "refused",
      latencyMs: 2,
      status: 502,
    })
    expect(
      (await readCore(() => Promise.resolve(new Response("not json")), clock()))
        .kind
    ).toBe("invalid")
    expect(
      (
        await readCore(
          () => Promise.resolve(json({ connectors: "none" })),
          clock()
        )
      ).kind
    ).toBe("invalid")
  })
})

describe("readServer", () => {
  it("parses the route's answer and treats 404 or junk as none", async () => {
    const diagnostics = server({ gate: gateLog, core: [], web: [] })
    expect(await readServer(() => Promise.resolve(json(diagnostics)))).toEqual(
      diagnostics
    )
    expect(
      await readServer(() =>
        Promise.resolve(new Response(null, { status: 404 }))
      )
    ).toBeNull()
    expect(
      await readServer(() => Promise.resolve(new Response("<html>")))
    ).toBeNull()
  })
})

describe("loadPanel", () => {
  it("reads the gate through /api/gate and everything else through the given fetch", async () => {
    const gateCalls: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        gateCalls.push(input)
        return Promise.resolve(
          input === "/api/gate/passkey/status"
            ? json({ enrolled: false, revoked: false, sessionExpiresAt: null })
            : json({ code: "unauthorized", message: "no session" }, 401)
        )
      })
    )
    const local: string[] = []
    const data = await loadPanel({
      fetch: (input) => {
        local.push(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url
        )
        return Promise.reject(new TypeError("down"))
      },
      now: () => 0,
      date: () => new Date("2026-12-01T10:00:00.000Z"),
      origin: "https://eido.example.invalid",
    })
    expect(gateCalls.sort()).toEqual([
      "/api/gate/audit/control",
      "/api/gate/passkey/status",
    ])
    expect(local.sort()).toEqual([
      "/api/core/connectors/health",
      "/dev/diagnostics",
      "/healthz",
    ])
    expect(data.readAt).toBe("2026-12-01T10:00:00.000Z")
    expect(passkeyText(data.gate.credential)).toBe("not enrolled, no session")
    expect(data.gate.control).toEqual({ kind: "expired" })
    expect(data.server).toBeNull()
    expect(healthSummary(data)).toEqual({
      role: "alert",
      message: "Not answering: web, core.",
    })
  })
})

describe("summaries", () => {
  it("compares the browser's path with the loopback probe", () => {
    expect(servePath(true, false)).toBe("ok")
    expect(servePath(false, true)).toBe("route broken")
    expect(servePath(false, false)).toBe("service down")
    expect(servePath(false, null)).toBe("unknown")
  })

  it("announces the services that do not answer", () => {
    expect(healthSummary(populated)).toEqual({
      role: "status",
      message: "Web, gate and core are answering.",
    })
    expect(healthSummary(unreachable)).toEqual({
      role: "alert",
      message: "Not answering: gate, core.",
    })
  })

  it("words each gate outcome", () => {
    expect(outcomeText({ kind: "ok", status: 200, value: null })).toBe("ok")
    expect(outcomeText({ kind: "unreachable" })).toBe("no answer")
    expect(outcomeText({ kind: "expired" })).toBe("no session (401)")
    expect(outcomeText({ kind: "step-up" })).toBe("needs step-up (403)")
    expect(
      outcomeText({ kind: "refused", status: 409, code: "conflict" })
    ).toBe("refused 409 conflict")
    expect(outcomeText({ kind: "invalid" })).toBe(
      "answer did not match its schema"
    )
  })

  it("words the passkey and control states", () => {
    expect(passkeyText(populated.gate.credential)).toBe(
      "enrolled, session until 2026-12-01T12:00:00.000Z"
    )
    expect(
      passkeyText({
        kind: "ok",
        status: 200,
        value: {
          enrolled: false,
          revoked: true,
          sessionExpiresAt: null,
          recovery: {
            startedAt: "2026-12-01T09:00:00.000Z",
            maturesAt: "2026-12-02T09:00:00.000Z",
            expiresAt: "2026-12-03T09:00:00.000Z",
          },
        },
      })
    ).toBe("revoked, no session, recovery pending")
    expect(passkeyText({ kind: "unreachable" })).toBe("no answer")
    expect(controlText(populated.gate.control)).toBe("verified")
    expect(
      controlText({ kind: "ok", status: 200, value: { enforced: false } })
    ).toBe("not enforced")
    expect(
      controlText({
        kind: "ok",
        status: 200,
        value: { enforced: true, denied: "keychain_locked" },
      })
    ).toBe("denied: keychain_locked")
    expect(controlText({ kind: "step-up" })).toBe("needs step-up (403)")
  })
})

describe("buildReport", () => {
  it("states each service, the serve path, connectors with hints, settings by name and the log", () => {
    const report = buildReport(populated, [...gateLog, ...webLog])
    expect(report).toContain("Web, gate and core are answering.")
    expect(report).toContain("web: up (3 ms), healthz 200")
    expect(report).toContain(
      "gate: up (4 ms), passkey enrolled, session until 2026-12-01T12:00:00.000Z, control verified"
    )
    expect(report).toContain("core: up (6 ms)")
    expect(report).toContain(
      "serve via https://eido.example.invalid: gate ok, core ok"
    )
    expect(report).toContain(
      "simplefin: degraded, 2 failures egress refused (connector_unknown) [connector_unknown: The connector is not pinned in the gate. Connect it on /connectors; the gate pins its reviewed manifest when it does.]"
    )
    expect(report).toContain("loopback core: down (1 ms)")
    expect(report).toContain("core log: missing")
    expect(report).toContain("settings set: EIDO_GATE_DATA_DIR")
    expect(report).toContain("settings unset: EIDO_TAILNET_HOST")
    expect(report).toContain(
      "2026-12-01T10:00:03.000Z gate warn egress.refused route=/egress/simplefin status=403 reason=connector_unknown [connector_unknown:"
    )
    expect(report).toContain("- web error output Error: listen EADDRINUSE")
  })

  it("names an unreachable path and missing server diagnostics", () => {
    const report = buildReport(
      { ...unreachable, server: null, web: { state: "down", latencyMs: 0 } },
      []
    )
    expect(report).toContain("web: down (0 ms)\n")
    expect(report).toContain(
      "serve via https://eido.example.invalid: gate unknown, core unknown"
    )
    expect(report).toContain("Server diagnostics: not available")
    expect(report).not.toContain("Connectors")
  })

  it("names a refused or off-schema core and a broken route", () => {
    expect(
      buildReport(
        { ...emptyLogs, core: { kind: "refused", latencyMs: 1, status: 502 } },
        []
      )
    ).toContain("core: up (1 ms), refused 502")
    expect(
      buildReport({ ...noServer, core: { kind: "invalid", latencyMs: 1 } }, [])
    ).toContain("core: up (1 ms), answer did not match its schema")
    expect(buildReport({ ...populated, gate: unreachable.gate }, [])).toContain(
      "gate route broken"
    )
  })

  it("caps the log at REPORT_ROWS lines and says none for empty setting lists", () => {
    const rows: LogRow[] = Array.from({ length: REPORT_ROWS + 3 }, (_, i) => ({
      service: "web",
      at: null,
      level: "info",
      component: "web",
      event: "output",
      trace: null,
      fields: { msg: `row ${i}` },
      text: `row ${i}`,
      reason: null,
    }))
    const report = buildReport(
      {
        ...populated,
        server: { ...server({ gate: [], core: [], web: [] }), settings: [] },
      },
      rows
    )
    expect(report).toContain(
      `Log (${REPORT_ROWS} of ${REPORT_ROWS + 3} shown rows)`
    )
    expect(report).toContain(`row ${REPORT_ROWS - 1}`)
    expect(report).not.toContain(`row ${REPORT_ROWS}\n`)
    expect(report).toContain("settings set: none")
    expect(report).toContain("settings unset: none")
  })
})
