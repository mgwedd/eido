import { afterEach, describe, expect, test, vi } from "vitest"
import type { GateMessagesSetup } from "@eido/schemas"
import {
  askForNames,
  checkSending,
  loadMessagesSetup,
  nextAction,
  readyText,
  type BroughtStep,
} from "@/lib/messages-setup"
import { setup } from "./fixtures/messages"

afterEach(() => vi.unstubAllGlobals())

describe("the one next action", () => {
  const next = (
    over: Partial<GateMessagesSetup>,
    skipped = false,
    brought?: BroughtStep
  ) => {
    const action = nextAction(setup(over), skipped, brought)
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
    [{ contacts: "not_asked", open: null }, ["names", "names"]],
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

  test.each<
    [
      BroughtStep,
      Partial<GateMessagesSetup>,
      boolean,
      [string, string] | undefined,
    ]
  >([
    // Sending is checked with no reader and nobody chosen.
    [
      "sending",
      { reader: "not_running", sending: "failed" },
      false,
      ["sending", "sending"],
    ],
    ["sending", { open: 0 }, false, ["people", "choose"]],
    // macOS asks for names on behalf of the reader, so that comes first.
    ["names", { contacts: "not_asked" }, false, ["names", "names"]],
    ["names", { contacts: "denied" }, false, ["names", "again"]],
    [
      "names",
      { contacts: "not_asked", reader: "no_disk_access" },
      false,
      ["disk", "again"],
    ],
    ["names", { contacts: "not_asked" }, true, undefined],
    ["names", {}, false, undefined],
  ])("%s brought forward with %o, left %s", (step, over, skipped, expected) => {
    expect(next(over, skipped, step)).toEqual(expected)
  })

  test.each<[Partial<GateMessagesSetup>, [string, string, string]]>([
    [
      { reader: "not_installed" },
      ["Messages reader", "Not installed", "waits"],
    ],
    [{ reader: "not_running" }, ["Messages reader", "Not running", "stopped"]],
    [{ reader: "no_disk_access" }, ["Full Disk Access", "Off", "waits"]],
    [{ connector: "off" }, ["Messages in eido", "Off", "waits"]],
    [{ open: 0 }, ["Who eido reads", "Nobody yet", "waits"]],
    [{ sending: "not_checked" }, ["Sending", "Not checked", "waits"]],
    [{ sending: "not_allowed" }, ["Sending", "Not allowed", "stopped"]],
  ])(
    "%o says how the step stands, never done apart from broken",
    (over, expected) => {
      const action = nextAction(setup(over), false)
      expect([action?.label, action?.detail, action?.mark]).toEqual(expected)
    }
  )

  test("says before the check that the Mac will ask and nothing is sent", () => {
    expect(nextAction(setup({ sending: "not_checked" }), false)?.text).toBe(
      "The Mac will ask to let eido control Messages. Nothing is sent."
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
