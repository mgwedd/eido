import { afterEach, describe, expect, test, vi } from "vitest"
import type { GateMessagesSetup } from "@eido/schemas"
import {
  askForNames,
  checkSending,
  loadMessagesSetup,
  nextAction,
  readyText,
  setupSteps,
} from "@/lib/messages-setup"
import { setup } from "./fixtures/messages"

afterEach(() => vi.unstubAllGlobals())

describe("the steps", () => {
  const states = (over: Partial<GateMessagesSetup>) =>
    setupSteps(setup(over)).map(({ id, state, detail }) => [id, state, detail])

  test("in order, all done", () => {
    expect(states({})).toEqual([
      ["reader", "done", "Running"],
      ["disk", "done", "On"],
      ["names", "done", "On"],
      ["people", "done", "3 chats open"],
      ["sending", "done", "iMessage and SMS"],
    ])
  })

  test("a reader that is not there leaves the rest unknown", () => {
    expect(
      states({
        reader: "not_installed",
        contacts: "unknown",
        open: null,
        sending: "not_checked",
      })
    ).toEqual([
      ["reader", "open", "Not installed"],
      ["disk", "open", "Not known yet"],
      ["names", "left", "Optional"],
      ["people", "open", "Not known yet"],
      ["sending", "open", "Not checked"],
    ])
  })

  test("the gate's own switch is a step only while it is off", () => {
    expect(states({ connector: "off" })[2]).toEqual(["on", "open", "Off"])
  })

  test("names turned down are left, not missing", () => {
    expect(states({ contacts: "denied" })[2]).toEqual(["names", "left", "Off"])
  })
})

describe("the one next action", () => {
  const next = (over: Partial<GateMessagesSetup>, skipped = false) => {
    const action = nextAction(setup(over), skipped)
    return action === undefined
      ? undefined
      : [
          action.step,
          action.control.kind === "command"
            ? action.control.command
            : action.control.kind,
        ]
  }

  test.each<[Partial<GateMessagesSetup>, [string, string] | undefined]>([
    [{ reader: "not_installed" }, ["reader", "pnpm install:messages-reader"]],
    [{ reader: "not_running" }, ["reader", "pnpm install:messages-reader"]],
    [{ reader: "outdated" }, ["reader", "pnpm install:messages-reader"]],
    [{ reader: "unknown_layout" }, ["reader", "again"]],
    [{ reader: "failed" }, ["reader", "again"]],
    [{ reader: "no_disk_access", connector: "off" }, ["disk", "again"]],
    [{ connector: "off", open: 0 }, ["on", "pnpm stack:gate connect messages"]],
    [{ contacts: "not_asked", open: 0 }, ["names", "names"]],
    [{ contacts: "denied", open: 0 }, ["people", "choose"]],
    [{ open: 0 }, ["people", "choose"]],
    [{ open: null }, ["people", "again"]],
    [{ sending: "not_checked" }, ["sending", "sending"]],
    [{ sending: "not_allowed" }, ["sending", "sending"]],
    [{ sending: "no_account" }, ["sending", "sending"]],
    [{ sending: "failed" }, ["sending", "sending"]],
    [{}, undefined],
  ])("%o", (over, expected) => {
    expect(next(over)).toEqual(expected)
  })

  test("names never stand in the way: skipped, or once someone is chosen", () => {
    expect(next({ contacts: "not_asked", open: 0 }, true)).toEqual([
      "people",
      "choose",
    ])
    expect(next({ contacts: "not_asked" })).toBeUndefined()
  })

  test("says before the check that the Mac will ask and nothing is sent", () => {
    expect(nextAction(setup({ sending: "not_checked" }), false)?.text).toBe(
      "The Mac will ask to let Eido control Messages. Nothing is sent."
    )
  })
})

test("one line is left when nothing is missing", () => {
  expect(readyText(setup())).toBe("3 chats open · sends over iMessage and SMS")
  expect(readyText(setup({ open: 1, sendsOver: [] }))).toBe(
    "1 chat open · sending on"
  )
})

describe("the requests", () => {
  const answer = (response: () => Response) => {
    const calls: [string, string | undefined][] = []
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push([url, init?.method])
        return Promise.resolve(response())
      })
    )
    return calls
  }

  test("reads and asks at their own addresses", async () => {
    const calls = answer(() => Response.json(setup()))
    const ready = { status: "ready", setup: setup() }
    expect(await loadMessagesSetup()).toEqual(ready)
    expect(await askForNames()).toEqual(ready)
    expect(await checkSending()).toEqual(ready)
    expect(calls).toEqual([
      ["/api/gate/messages/setup", undefined],
      ["/api/gate/messages/setup/contacts", "POST"],
      ["/api/gate/messages/setup/sending", "POST"],
    ])
  })

  test.each([
    ["expired", () => Response.json({}, { status: 401 })],
    ["failed", () => Response.json({}, { status: 502 })],
    ["failed", () => Response.json({ reader: "ready" })],
    ["failed", () => new Response("nope")],
  ])("is %s on an answer it cannot use", async (status, response) => {
    answer(response)
    expect(await loadMessagesSetup()).toEqual({ status })
  })
})
