import { afterEach, describe, expect, test, vi } from "vitest"
import type { StackJobStatus } from "@eido/schemas"
import {
  actable,
  actingMessage,
  healthTitle,
  inOrder,
  isStopped,
  jobRefusal,
  loadLoginItem,
  partList,
  partsLine,
  requestJob,
  setLoginItem,
  stopEffect,
} from "../lib/admin/status"
import { llamaOnly, running, starting, stopped } from "./fixtures/admin-status"
import {
  backupFresh,
  backupNeverRun,
  backupStale,
  chainBroken,
  chainOk,
} from "./fixtures/settings"
import { problem, setup } from "./fixtures/setup"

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

describe("loadLoginItem", () => {
  const read = () => loadLoginItem(new AbortController().signal)

  test.each([
    [
      () => Response.json({ enabled: true }),
      { kind: "ready" as const, enabled: true },
    ],
    [() => apiError(501, "unsupported_platform"), { kind: "unsupported" }],
    [() => apiError(502, "supervisor_failed"), { kind: "failed" }],
    [() => Response.json({ enabled: "yes" }), { kind: "failed" }],
  ])("%s", async (answer, item) => {
    route({ "/admin/login-item": answer })
    expect(await read()).toEqual(item)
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

describe("the words", () => {
  test("one part goes by its name, more by their number", () => {
    expect(partList(["core"])).toBe("Mail, calendar and files")
    expect(partList(["core", "llama"])).toBe("2 parts")
    expect(actingMessage("start", ["core"])).toBe(
      "Starting Mail, calendar and files…"
    )
    expect(actingMessage("restart", ["core", "llama"])).toBe(
      "Restarting 2 parts…"
    )
  })

  test("refusals have their own words, others fall back to the verb and the part", () => {
    expect(jobRefusal("stop", ["core"], "busy")).toBe(
      "Something else is starting or stopping."
    )
    expect(jobRefusal("start", ["core"], "stack_not_running")).toBe(
      "eido is not running on the Mac."
    )
    expect(jobRefusal("start", ["core"], "supervisor_unavailable")).toBe(
      "eido cannot start or stop its parts right now."
    )
    expect(jobRefusal("stop", ["core"], "unreachable")).toBe(
      "eido did not answer. Nothing changed."
    )
    expect(jobRefusal("restart", ["llama"], "supervisor_failed")).toBe(
      "Could not restart AI on this Mac."
    )
  })

  test("turning the model off costs less than turning the reader off", () => {
    expect(stopEffect(["llama"])).not.toContain("sync")
    expect(stopEffect(["core", "llama"])).toContain("no sync")
  })

  test("the line says what is not running, and counts from two", () => {
    const only = (
      name: "core" | "web",
      state: StackJobStatus["processes"][number]["state"]
    ) => partsLine([{ name, state, controllable: false }])
    expect(partsLine(running)).toBe("All parts are running")
    expect(partsLine(stopped)).toBe("2 parts are not running")
    expect(only("web", "stopping")).toBe("This app is stopping")
    expect(only("core", "stopped")).toBe("Mail, calendar and files is off")
  })

  test("the parts come in one order, whatever order the Mac lists them in", () => {
    expect(inOrder([...running].reverse()).map(({ name }) => name)).toEqual([
      "gate",
      "web",
      "core",
      "llama",
    ])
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

  test("only both parts off leave eido without any answer", () => {
    expect(isStopped(stopped)).toBe(true)
    expect(isStopped(llamaOnly)).toBe(false)
  })
})

describe("the title", () => {
  const whole = { backup: backupFresh, chain: chainOk }

  test("healthy needs every part on, no problem, a backup that is not old and a whole record", () => {
    expect(healthTitle(setup(), running, whole)).toBe("eido is healthy")
    expect(healthTitle(setup(), stopped, whole)).toBe("Part of eido is off")
    // A model that was never set up is something to do, not something that went off.
    expect(healthTitle(setup(), llamaOnly, whole)).toBe("eido needs a look")
    expect(
      healthTitle(setup({ problems: [problem()] }), llamaOnly, whole)
    ).toBe("eido works, with one thing to look at")
    expect(healthTitle(setup({ mac: "not-answering" }), undefined, whole)).toBe(
      "Part of eido is off"
    )
    expect(
      healthTitle(setup({ problems: [problem({ level: "stop" })] }), running, {
        ...whole,
      })
    ).toBe("eido needs a look")
    expect(healthTitle(setup(), running, { backup: backupStale })).toBe(
      "eido needs a look"
    )
    expect(healthTitle(setup(), running, { chain: chainBroken })).toBe(
      "eido needs a look"
    )
  })

  test("something that waits is in the title, so it never stands beside healthy", () => {
    expect(healthTitle(setup({ problems: [problem()] }), running, whole)).toBe(
      "eido works, with one thing to look at"
    )
    expect(
      healthTitle(setup({ problems: [problem(), problem()] }), running, whole)
    ).toBe("eido works, with two things to look at")
  })

  test("a note, or a backup nobody set up, does not make it unwell", () => {
    expect(
      healthTitle(setup({ problems: [problem({ level: "note" })] }), running, {
        backup: backupNeverRun,
        chain: chainOk,
      })
    ).toBe("eido is healthy")
  })

  test("nothing is called healthy before the parts, the backup and the record are read", () => {
    expect(healthTitle(setup(), undefined, whole)).toBeNull()
    expect(healthTitle(setup(), running, { backup: backupFresh })).toBeNull()
    expect(healthTitle(setup(), running, { chain: chainOk })).toBeNull()
  })
})
