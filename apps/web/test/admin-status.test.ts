import { afterEach, describe, expect, test, vi } from "vitest"
import {
  actable,
  actingMessage,
  healthTitle,
  checksSummary,
  jobRefusal,
  loadProcesses,
  loadStatus,
  requestJob,
  setLoginItem,
  splitChecks,
  transitMessage,
} from "../lib/admin/status"
import {
  doctorAllOk,
  doctorMixed,
  keychainLocked,
  llamaOnly,
  running,
  stackAvailable,
  stackUnavailable,
  starting,
  stopped,
  stopping,
} from "./fixtures/admin-status"
import {
  backupFresh,
  backupStale,
  chainBroken,
  chainOk,
} from "./fixtures/settings"

afterEach(() => vi.unstubAllGlobals())

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url

const apiError = (status: number, code: string) =>
  Response.json({ code, message: code }, { status })

/** A fetch stub answering by path; a path it does not know answers 404. */
function route(table: Record<string, () => Response>) {
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const path = urlOf(input).replace("/api/gate", "")
    const make = table[path]
    return Promise.resolve(make ? make() : apiError(404, "not_found"))
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

describe("loadStatus", () => {
  test("reads the stack, the checks and the login item", async () => {
    route({
      "/admin/stack": () => Response.json(stackAvailable(running)),
      "/admin/doctor": () => Response.json(doctorMixed),
      "/admin/login-item": () => Response.json({ enabled: true }),
    })
    expect(await loadStatus()).toEqual({
      status: "ready",
      processes: running,
      checks: { kind: "ready", checks: doctorMixed.checks },
      loginItem: { kind: "ready", enabled: true },
    })
  })

  test("a supervisor that is down on the stack route is down, without reading the rest", async () => {
    const fetchMock = route({
      "/admin/stack": () => Response.json(stackUnavailable),
    })
    expect(await loadStatus()).toEqual({ status: "down" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test("a supervisor that goes down between the reads is down", async () => {
    route({
      "/admin/stack": () => Response.json(stackAvailable(running)),
      "/admin/doctor": () => apiError(503, "supervisor_unavailable"),
      "/admin/login-item": () => apiError(503, "supervisor_unavailable"),
    })
    expect(await loadStatus()).toEqual({ status: "down" })
  })

  test("a platform without a login item reads as unsupported, checks still shown", async () => {
    route({
      "/admin/stack": () => Response.json(stackAvailable(running)),
      "/admin/doctor": () => Response.json(doctorMixed),
      "/admin/login-item": () => apiError(501, "unsupported_platform"),
    })
    const result = await loadStatus()
    expect(result).toMatchObject({
      status: "ready",
      loginItem: { kind: "unsupported" },
      checks: { kind: "ready" },
    })
  })

  test("a failed doctor or login read is shown as failed in its own card", async () => {
    route({
      "/admin/stack": () => Response.json(stackAvailable(running)),
      "/admin/doctor": () => apiError(502, "supervisor_failed"),
      "/admin/login-item": () => apiError(502, "supervisor_failed"),
    })
    expect(await loadStatus()).toMatchObject({
      status: "ready",
      checks: { kind: "failed" },
      loginItem: { kind: "failed" },
    })
  })

  test("a gate that does not answer is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network")))
    )
    expect(await loadStatus()).toEqual({ status: "unreachable" })
  })

  test("a 401 is expired, from the stack read and from a later read", async () => {
    route({ "/admin/stack": () => apiError(401, "unauthenticated") })
    expect(await loadStatus()).toEqual({ status: "expired" })
    route({
      "/admin/stack": () => Response.json(stackAvailable(running)),
      "/admin/doctor": () => apiError(401, "unauthenticated"),
      "/admin/login-item": () => Response.json({ enabled: false }),
    })
    expect(await loadStatus()).toEqual({ status: "expired" })
  })

  test("an error or a malformed stack answer is an error", async () => {
    route({ "/admin/stack": () => apiError(500, "internal") })
    expect(await loadStatus()).toEqual({ status: "error" })
    route({ "/admin/stack": () => Response.json({ supervisor: "maybe" }) })
    expect(await loadStatus()).toEqual({ status: "error" })
  })
})

describe("loadProcesses", () => {
  test("returns the processes while the supervisor answers", async () => {
    route({ "/admin/stack": () => Response.json(stackAvailable(starting)) })
    expect(await loadProcesses()).toEqual(starting)
  })

  test("returns nothing when the supervisor is down or the read fails", async () => {
    route({ "/admin/stack": () => Response.json(stackUnavailable) })
    expect(await loadProcesses()).toBeUndefined()
    route({ "/admin/stack": () => apiError(500, "internal") })
    expect(await loadProcesses()).toBeUndefined()
  })
})

describe("requests", () => {
  test("a job posts the named parts to its verb's path", async () => {
    const fetchMock = route({
      "/admin/stack/restart": () =>
        Response.json({ processes: starting, tasks: [] }, { status: 202 }),
    })
    const outcome = await requestJob("restart", ["core", "llama"])
    expect(outcome).toMatchObject({ kind: "ok", status: 202 })
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe("/api/gate/admin/stack/restart")
    expect(init?.method).toBe("POST")
    expect(init?.body).toBe(JSON.stringify({ names: ["core", "llama"] }))
  })

  test("the login item posts the wanted state", async () => {
    const fetchMock = route({
      "/admin/login-item": () => Response.json({ enabled: false }),
    })
    expect(await setLoginItem(false)).toMatchObject({
      kind: "ok",
      value: { enabled: false },
    })
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ enabled: false })
    )
  })
})

describe("messages", () => {
  test("acting names the verb and the parts", () => {
    expect(actingMessage("start", ["core"])).toBe("Starting Core…")
    expect(actingMessage("stop", ["llama"])).toBe("Stopping AI model…")
    expect(actingMessage("restart", ["core", "llama"])).toBe(
      "Restarting Core and AI model…"
    )
  })

  test("transit names only the parts on their way", () => {
    expect(transitMessage(starting)).toBe("Starting Core and AI model…")
    expect(transitMessage(stopping)).toBe("Stopping Core and AI model…")
    expect(transitMessage(running)).toBeUndefined()
    expect(transitMessage(stopped)).toBeUndefined()
    expect(
      transitMessage([
        { name: "core", state: "starting", controllable: true },
        { name: "llama", state: "stopping", controllable: true },
      ])
    ).toBe("Starting Core… Stopping AI model…")
  })

  test("refusals have their own words, others fall back to the verb and the part", () => {
    expect(jobRefusal("stop", ["core"], "busy")).toBe(
      "Something else is starting or stopping."
    )
    expect(jobRefusal("start", ["core"], "stack_not_running")).toBe(
      "eido's gate is not running."
    )
    expect(jobRefusal("start", ["core"], "supervisor_unavailable")).toBe(
      "eido cannot start or stop its parts right now."
    )
    expect(jobRefusal("restart", ["core", "llama"], "supervisor_failed")).toBe(
      "Could not restart Core and AI model."
    )
  })
})

describe("what can be turned on or off", () => {
  test("a running part can stop, a stopped one can start, others neither", () => {
    expect(actable("stop", running)).toEqual(["core", "llama"])
    expect(actable("start", running)).toEqual([])
    expect(actable("start", stopped)).toEqual(["core", "llama"])
    expect(actable("restart", llamaOnly)).toEqual(["core"])
    expect(actable("start", llamaOnly)).toEqual([])
    expect(actable("stop", starting)).toEqual([])
  })

  test("a Core the Mac itself runs is left alone", () => {
    expect(
      actable("stop", [
        { name: "core", state: "running", controllable: false },
        { name: "llama", state: "running", controllable: true },
      ])
    ).toEqual(["llama"])
  })
})

describe("the title", () => {
  const status = (
    processes = running,
    checks = doctorAllOk.checks
  ): Parameters<typeof healthTitle>[0] => ({
    status: "ready",
    processes,
    checks: { kind: "ready", checks },
    loginItem: { kind: "unsupported" },
  })

  test("healthy needs every part on, no failed check, a fresh backup and a whole record", () => {
    expect(healthTitle(status(), { backup: backupFresh, chain: chainOk })).toBe(
      "eido is healthy"
    )
    expect(healthTitle(status(llamaOnly), {})).toBe("Part of eido is off")
    expect(healthTitle(status(running, doctorMixed.checks), {})).toBe(
      "eido needs a look"
    )
    expect(healthTitle({ ...status(), checks: { kind: "failed" } }, {})).toBe(
      "eido needs a look"
    )
    expect(healthTitle(status(), { backup: backupStale })).toBe(
      "eido needs a look"
    )
    expect(healthTitle(status(), { chain: chainBroken })).toBe(
      "eido needs a look"
    )
  })

  test("something that waits is in the title, so it never stands beside healthy", () => {
    const record = { backup: backupFresh, chain: chainOk }
    expect(healthTitle(status(running, [keychainLocked]), record)).toBe(
      "eido works, with 1 thing to look at"
    )
    expect(
      healthTitle(status(running, [keychainLocked, keychainLocked]), record)
    ).toBe("eido works, with 2 things to look at")
  })

  test("nothing is called healthy before the backup and the record are read", () => {
    expect(healthTitle(status(), {})).toBeNull()
    expect(healthTitle(status(), { backup: backupFresh })).toBeNull()
    expect(healthTitle(status(), { chain: chainOk })).toBeNull()
  })
})

describe("checks", () => {
  test("the summary counts each status and leaves out zeros", () => {
    expect(checksSummary(doctorMixed.checks)).toBe(
      "3 OK · 2 warnings · 1 failed"
    )
    expect(
      checksSummary(doctorMixed.checks.filter((c) => c.status === "warn"))
    ).toBe("2 warnings")
    expect(
      checksSummary(doctorMixed.checks.filter((c) => c.id === "keychain"))
    ).toBe("1 warning")
    expect(checksSummary([])).toBe("No checks")
  })

  test("failures come before warnings, each keeping its order, and OK checks are apart", () => {
    const { issues, ok } = splitChecks(doctorMixed.checks)
    expect(issues.map((c) => c.id)).toEqual([
      "llama-health",
      "keychain",
      "tailscale",
    ])
    expect(ok.map((c) => c.id)).toEqual(["node", "vault", "ports"])
  })
})
