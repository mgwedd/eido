// @vitest-environment happy-dom
import { act, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { CoreApiAskResponse, GateInferenceRoutes } from "@eido/schemas"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { SettingsProposalState } from "@/lib/ask-settings"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { AskScreenAt } from "./ask-screen"
import {
  movedRoutes,
  routesAnswered,
  routesInForce,
  settingsAnswered,
  toolsInForce,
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
    "/api/gate/inference/routes": routesInForce,
    "/api/gate/permissions/tools": toolsInForce,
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

/** The route proposal, over the list in force as the test sets it. */
const routesOver = (
  list: GateInferenceRoutes,
  payload: GateInferenceRoutes = movedRoutes
): CoreApiAskResponse => ({
  ...routesAnswered,
  proposals: (routesAnswered.proposals ?? []).slice(0, 1).map((proposal) => ({
    ...proposal,
    ceremony: {
      purpose: "policy.set",
      target: "inference-routes",
      route: "/inference/routes/prepare",
      payload,
      replaces: settingHash(list),
    },
  })),
})

test(
  "shows every difference that would be signed, one that was not asked for too",
  async () => {
    // Core says "Summaries to the cloud". The list it made also sends searches there again.
    const list: GateInferenceRoutes = { buckets: [] }
    inForce["/api/gate/inference/routes"] = list
    await show(routesOver(list))
    expect(lines()).toEqual([
      "Planning a search: Local model to Anthropic test-model, leaves your Mac",
      "Summaries: Local model to Anthropic test-model, leaves your Mac",
    ])
    expect(buttons()).toEqual(["Sign with passkey"])
    // Core's own words for the change are nowhere on the card.
    expect(card()?.textContent).not.toContain("bucket cloud")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "cannot sign once another card changed the setting it was made from",
  async () => {
    await show(routesOver(routesInForce))
    expect(buttons()).toEqual(["Sign with passkey"])
    inForce["/api/gate/inference/routes"] = { buckets: [] }
    act(() => savedElsewhere())
    await waitUntil(() => buttons().length === 0, "the card can still sign")
    expect(card()?.textContent).toBe(
      "AI modelThis setting changed since. Ask again."
    )
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "names what opens before the passkey, when a tap was not enough",
  async () => {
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
    await show(routesOver(routesInForce, routesInForce))
    expect(card()?.textContent).toBe("AI modelIt is so already.")
    expect(buttons()).toEqual([])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "offers only another read while the setting in force cannot be read",
  async () => {
    inForce = {}
    await show(routesOver(routesInForce))
    expect(buttons()).toEqual(["Retry"])
    inForce["/api/gate/inference/routes"] = routesInForce
    act(() => card()?.querySelector("button")?.click())
    await waitUntil(
      () => buttons()[0] === "Sign with passkey",
      "the card was never read again"
    )
    expect(lines()).toEqual([
      "Summaries: Local model to Anthropic test-model, leaves your Mac",
    ])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "keeps on screen what the owner confirmed, once it is in force",
  async () => {
    const result = routesOver(routesInForce)
    await show(result)
    inForce["/api/gate/inference/routes"] = movedRoutes
    await show(result, { status: "saved" })
    act(() => savedElsewhere())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(card()?.querySelector('[role="status"]')?.textContent).toBe(
      "Signed and saved."
    )
    expect(lines()).toEqual([
      "Summaries: Local model to Anthropic test-model, leaves your Mac",
    ])
  },
  WAITING_TEST_TIMEOUT_MS
)
