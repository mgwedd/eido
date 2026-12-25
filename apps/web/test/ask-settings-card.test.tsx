// @vitest-environment happy-dom
import { act, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { CoreApiAskResponse, GateSettingsTools } from "@eido/schemas"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { SettingsProposalState } from "@/lib/ask-settings"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { AskScreenAt } from "./ask-screen"
import {
  settingsAnswered,
  toolsInForce,
  turnedOff,
  turnedOn,
} from "./fixtures/ask"
import { settingHash } from "./owner-gate"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
/** What the gate has in force, by path; `undefined` is a gate that does not answer. */
let inForce: Record<string, unknown>
/** Tells every card that a setting was saved somewhere else on the page. */
let savedElsewhere: () => void

function Elsewhere() {
  const tell = useSettingsChanged(() => undefined)
  useEffect(() => {
    savedElsewhere = tell
  }, [tell])
  return null
}

beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  inForce = {
    "/api/gate/permissions/tools": turnedOff,
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const answer = inForce[url]
      return answer === undefined
        ? Promise.reject(new TypeError("network"))
        : Promise.resolve(Response.json(answer))
    })
  )
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const card = () => container.querySelector('[aria-label="Settings proposals"]')
const lines = () =>
  [...(card()?.querySelectorAll("ul li") ?? [])].map((li) => li.textContent)
const buttons = () =>
  [...(card()?.querySelectorAll("button") ?? [])].map((b) => b.textContent)

const onSign = vi.fn()

async function show(
  result: CoreApiAskResponse,
  state?: SettingsProposalState
): Promise<void> {
  await act(async () => {
    root.render(
      <>
        <Elsewhere />
        <AskScreenAt
          turns={[{ status: "ready", question: "Change it", result }]}
          actions={{
            settings: state === undefined ? {} : { 0: state },
            onSign,
          }}
        />
      </>
    )
    await Promise.resolve()
  })
  await waitUntil(
    () => card()?.textContent?.includes("Reading the setting") === false,
    "the setting in force was never read"
  )
}

/** The tool-limit proposal, over the list in force as the test sets it. */
const toolsOver = (
  list: GateSettingsTools,
  payload: GateSettingsTools = turnedOn
): CoreApiAskResponse => ({
  ...settingsAnswered,
  proposals: (settingsAnswered.proposals ?? []).slice(0, 1).map((proposal) => ({
    ...proposal,
    ceremony: {
      purpose: "policy.set",
      target: "settings-tools",
      route: "/permissions/tools/prepare",
      payload,
      replaces: settingHash(list),
    },
  })),
})

test(
  "shows every difference that would be signed, one that was not asked for too",
  async () => {
    // Core says "tool settings_read". The list it made also turns another one on.
    await show(
      toolsOver(turnedOff, {
        tools: [
          ...turnedOn.tools,
          { name: "file_roots_read", enabled: true, approval: "none" },
        ],
      })
    )
    expect(lines()).toEqual([
      "settings_read: off to on, no approval",
      "file_roots_read: as eido ships it to on, no approval",
    ])
    expect(buttons()).toEqual(["Sign with passkey"])
    // Core's own words for the change are nowhere on the card.
    expect(card()?.textContent).not.toContain("approval none")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "cannot sign once another card changed the setting it was made from",
  async () => {
    await show(toolsOver(turnedOff))
    expect(buttons()).toEqual(["Sign with passkey"])
    inForce["/api/gate/permissions/tools"] = toolsInForce
    act(() => savedElsewhere())
    await waitUntil(() => buttons().length === 0, "the card can still sign")
    expect(card()?.textContent).toBe(
      "Settings toolsThis setting changed since. Ask again."
    )
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "names what opens before the passkey, when a tap was not enough",
  async () => {
    inForce["/api/gate/permissions/tools"] = toolsInForce
    await show(settingsAnswered, { status: "opens" })
    expect(card()?.querySelector('[role="alert"]')?.textContent).toBe(
      "This opens something, so it needs your passkey: settings_read. Nothing changed."
    )
    expect(lines()).toEqual(["settings_read: as eido ships it to off"])
    expect(buttons()).toEqual(["Sign with passkey"])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "offers nothing to sign when the change does nothing",
  async () => {
    await show(toolsOver(turnedOff, turnedOff))
    expect(card()?.textContent).toBe("Settings toolsIt is so already.")
    expect(buttons()).toEqual([])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "offers only another read while the setting in force cannot be read",
  async () => {
    inForce = {}
    await show(toolsOver(turnedOff))
    expect(buttons()).toEqual(["Retry"])
    inForce["/api/gate/permissions/tools"] = turnedOff
    act(() => card()?.querySelector("button")?.click())
    await waitUntil(
      () => buttons()[0] === "Sign with passkey",
      "the card was never read again"
    )
    expect(lines()).toEqual(["settings_read: off to on, no approval"])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "keeps on screen what the owner confirmed, once it is in force",
  async () => {
    const result = toolsOver(turnedOff)
    await show(result)
    inForce["/api/gate/permissions/tools"] = turnedOn
    await show(result, { status: "saved" })
    act(() => savedElsewhere())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(card()?.querySelector('[role="status"]')?.textContent).toBe(
      "Signed and saved."
    )
    expect(lines()).toEqual(["settings_read: off to on, no approval"])
  },
  WAITING_TEST_TIMEOUT_MS
)
