// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { GateInferenceRoutes } from "@eido/schemas"
import { AdminInferenceView } from "../components/admin-inference-view"
import { holdRoutesDraft } from "../lib/admin/routes-draft"
import { AdminProvider } from "../components/admin-step-up"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  controlPrepared,
  fakeGate,
  json,
  type Call,
} from "./fixtures/admin-connectors"
import {
  capabilities,
  emptyRoutes,
  routes,
  routesPrepared,
  sentRoutes,
  withKey,
} from "./fixtures/inference"
import { settingHash } from "./owner-gate"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const router = { push: vi.fn() }
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/admin/inference",
}))

const FUTURE = "2099-01-01T00:00:00.000Z"
const KEY = "sk-example-0000-aaaa"

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  router.push.mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  holdRoutesDraft({ buckets: [] }, null)
})

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function settle() {
  await act(async () => {
    await tick(10)
  })
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await settle()
  if (!condition()) throw new Error("timed out waiting")
}

const text = () => document.body.textContent ?? ""
const prompting = () => text().includes("Sign this change")

/** Waits for the sign prompt, signs, and waits for it to close and the outcome to land. */
async function sign() {
  await waitFor(prompting)
  await click(document.body, "Sign with passkey")
  await waitFor(() => !prompting())
  await settle()
}

/** Confirms the tap that removes the Anthropic key. */
async function confirmRemoval() {
  const asking = () => text().includes("Remove the Anthropic key?")
  await waitFor(asking)
  await click(document.body, "Remove the Anthropic key")
  await waitFor(() => !asking())
  await settle()
}

type Extra = Record<string, (call: Call) => Response | Promise<Response>>

/** A gate holding `list`, whose prepare answers with whatever list it is sent. */
function stubGate(list: GateInferenceRoutes = routes, extra: Extra = {}) {
  const gate = fakeGate({
    "GET /inference/routes": () => json(200, list),
    "GET /inference/capabilities": () => json(200, capabilities),
    "GET /auth/step-up": () => json(200, { expiresAt: FUTURE }),
    "POST /inference/routes/prepare": (call) =>
      json(200, routesPrepared(sentRoutes(call.body))),
    "POST /inference/routes/complete": () => json(200, { saved: true }),
    "POST /inference/keys/prepare": (call) => {
      const { vendor, action } = call.body as {
        vendor: string
        action: "set" | "remove"
      }
      return json(
        200,
        controlPrepared(`inference_key:${vendor}`, {
          action: `inference.key.${action}`,
          vendor,
          ...(vendor === "gemini" && action === "set"
            ? { notice: "use a billing-enabled (paid tier) key" }
            : {}),
        })
      )
    },
    "POST /inference/keys/set": (call) =>
      json(200, {
        vendor: (call.body as { vendor: string }).vendor,
        action: "set",
      }),
    "POST /inference/keys/remove": (call) =>
      json(200, {
        vendor: (call.body as { vendor: string }).vendor,
        action: "remove",
      }),
    "POST /control/narrow": () => json(200, {}),
    ...extra,
  })
  vi.stubGlobal("fetch", gate.fetch)
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  return gate
}

function phone(mobile: boolean) {
  vi.stubGlobal("matchMedia", () => ({
    matches: mobile,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
}

async function render(mobile = false) {
  phone(mobile)
  act(() => {
    root.render(
      <AdminProvider>
        <AdminInferenceView />
      </AdminProvider>
    )
  })
  await settle()
}

/** A button by its accessible name: the aria-label, or else its visible text. */
function button(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name
  )
  if (found === undefined) throw new Error(`no button ${name}`)
  return found
}

const has = (scope: ParentNode, name: string) => {
  try {
    button(scope, name)
    return true
  } catch {
    return false
  }
}

async function click(scope: ParentNode, name: string) {
  await act(async () => {
    button(scope, name).click()
    await tick(10)
  })
}

/** The vendor menu's choices, which open outside the page's own container. */
const vendorChoices = () => [
  ...document.querySelectorAll<HTMLElement>("[role=menuitemradio]"),
]

/** The nth input or select whose label reads `label`. */
function field(label: string, nth = 0): HTMLInputElement & HTMLSelectElement {
  const labelled = [...container.querySelectorAll("label")].filter(
    (l) => l.textContent === label
  )[nth]
  const found =
    labelled &&
    container.querySelector<HTMLInputElement & HTMLSelectElement>(
      `#${CSS.escape(labelled.htmlFor)}`
    )
  if (!found) throw new Error(`no field ${label} #${nth}`)
  return found
}

function typeInto(target: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )
  act(() => {
    descriptor?.set?.call(target, value)
    target.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

async function openVendors() {
  await act(async () => {
    field("Vendor").click()
    await tick(10)
  })
}

async function chooseVendor(name: string) {
  await act(async () => {
    vendorChoices()
      .find((item) => item.textContent === name)
      ?.click()
    await tick(10)
  })
}

async function pick(name: string) {
  await click(container, `Route ${name}`)
}

const bucketNames = () =>
  [...container.querySelectorAll('section[aria-label="Routes"] ol > li')]
    .map((li) => li.querySelector("button[aria-label^='Route ']"))
    .filter((b) => b !== null)
    .map((b) => b.getAttribute("aria-label"))

const bar = () => container.querySelector('[aria-label="Unsaved changes"]')
const calls = (gate: { calls: Call[] }, path: string) =>
  gate.calls.filter((c) => c.path === path)

async function apply() {
  await click(container, "Apply")
}

/** The whole list the last save sent. */
const sentList = (gate: { calls: Call[] }) => {
  const last = calls(gate, "/inference/routes/complete").at(-1)
  return (last?.body as { routes: GateInferenceRoutes }).routes
}

describe("loading", () => {
  it("opens the first bucket in the editor on desktop and lists every bucket", async () => {
    stubGate()
    await render()
    expect(bucketNames()).toStrictEqual([
      "Route 1, Summaries",
      "Route 2, Private asks",
      "Route 3, Extraction",
    ])
    expect(field("Name").value).toBe("Summaries")
    expect(field("Max input tokens").value).toBe("8000")
    expect(field("Model").value).toBe("claude-example-1")
    expect(bar()).toBeNull()
    expect(text()).toContain("Anything else → Local model")
  })

  it("shows the empty state and lets the first bucket be added", async () => {
    stubGate(emptyRoutes)
    await render()
    expect(text()).toContain("Everything runs on this Mac")
    await click(container, "Add route")
    expect(field("Name").value).toBe("")
    expect(text()).toContain("Route 1 of 1")
    expect(text()).toContain("Kinds of work")
  })

  it("says when the gate cannot be reached and reads again on Retry", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("down")))
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "No answer from your Mac"
    )
    stubGate()
    await click(container, "Retry")
    await waitFor(() => bucketNames().length === 3)
  })

  it("says when the answer is unusable", async () => {
    stubGate(routes, {
      "GET /inference/capabilities": () => json(200, { x: 1 }),
    })
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "The routes could not be read."
    )
  })

  it("sends the owner to sign in again when the session ended", async () => {
    stubGate(routes, { "GET /inference/routes": () => json(401, {}) })
    await render()
    expect(router.push).toHaveBeenCalledWith(
      "/unlock?next=%2Fadmin%2Finference&expired=1"
    )
  })

  it("shows the editor only after a bucket is picked on a phone, and goes back", async () => {
    stubGate()
    await render(true)
    expect(container.textContent).not.toContain("Kinds of work")
    expect(text()).toContain("Vendor keys")
    await pick("2, Private asks")
    expect(field("Name").value).toBe("Private asks")
    expect(has(container, "Add route")).toBe(false)
    await click(container, "Routes")
    expect(bucketNames()).toHaveLength(3)
    expect(text()).not.toContain("Kinds of work")
  })
})

describe("editing a bucket", () => {
  it("renames a bucket and signs the whole list", async () => {
    const gate = stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    expect(bar()?.textContent).toContain(
      "1 route edited. Not live until saved."
    )
    expect(bucketNames()[0]).toBe("Route 1, Digests")
    await click(container, "Review and save")
    await waitFor(prompting)
    expect(text()).toContain("Save 3 routes")
    expect(text()).toContain("Summaries")
    expect(text()).toContain("Routes after")
    await click(document.body, "Sign with passkey")
    await waitFor(() => !prompting())
    await settle()
    const [renamed, ...rest] = sentList(gate).buckets
    expect(renamed?.name).toBe("Digests")
    expect(rest.map((b) => b.name)).toStrictEqual([
      "Private asks",
      "Extraction",
    ])
    expect(calls(gate, "/inference/routes/complete")[0]?.body).toMatchObject({
      authorization: { id: "routes-1", assertion: FAKE_ASSERTION },
    })
    expect(text()).toContain("Routes saved. They apply to the next request.")
    expect(bar()).toBeNull()
  })

  it("refuses to apply a bad bucket and says why", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "-bad")
    typeInto(field("Max input tokens"), "0")
    await apply()
    expect(text()).toContain(
      "Use 1–64 characters: letters, digits, spaces, . _ -, starting with a letter or digit."
    )
    expect(text()).toContain("Use a whole number from 1 to 1,000,000.")
    expect(bar()).toBeNull()
  })

  it("says a name is taken by another bucket", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Extraction")
    await apply()
    expect(text()).toContain("Another route already has this name.")
  })

  it("keeps a local-only kind from a vendor, and leaves a kind another bucket holds open", async () => {
    stubGate()
    await render()
    const chip = (kind: string) => button(container, kind)
    // Summaries holds a vendor, so only remote-eligible kinds are open to it.
    expect(chip("Planning a search").disabled).toBe(true)
    expect(chip("Planning a search").title).toBe(
      "Stays on this Mac while a vendor is in the chain."
    )
    expect(chip("Facts in documents").disabled).toBe(false)
    expect(chip("Facts in documents").title).toBe("")
    expect(chip("Summaries").getAttribute("aria-pressed")).toBe("true")
  })

  it("lets a later bucket take a kind an earlier one holds, and says it is a fall-through", async () => {
    const gate = stubGate()
    await render()
    expect(text()).not.toContain("An earlier route")
    expect(text()).not.toContain("also sits in")
    await pick("3, Extraction")
    await click(container, "Summaries")
    expect(text()).toContain(
      "Summaries also sits in Summaries, which comes first."
    )
    await apply()
    expect(text()).not.toContain("Another route")
    expect(text()).toContain("An earlier route also takes Summaries")
    await pick("1, Summaries")
    expect(text()).not.toContain("also sits in")
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets.map((b) => b.kinds)).toStrictEqual([
      ["digest.summarize", "conversation.compact"],
      ["ask.plan", "ask.answer"],
      ["digest.summarize", "extraction.fields"],
    ])
  })

  it("adds and removes a kind", async () => {
    const gate = stubGate()
    await render()
    await pick("3, Extraction")
    await click(container, "Turning requests into steps")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets[2]?.kinds).toStrictEqual([
      "extraction.fields",
      "propose.intents",
    ])
    await click(container, "Facts in documents")
    await click(container, "Turning requests into steps")
    await apply()
    expect(text()).toContain("Pick at least one kind of work.")
  })

  it("switches the provider and sends a vendor with its model and Headroom setting", async () => {
    const gate = stubGate()
    await render()
    await pick("3, Extraction")
    await click(container, "Vendor")
    expect(field("Vendor").textContent).toBe("Anthropic")
    await openVendors()
    expect(
      vendorChoices().map((item) => [
        item.textContent,
        item.getAttribute("aria-checked"),
      ])
    ).toContainEqual(["Anthropic", "true"])
    await chooseVendor("OpenAI")
    expect(container.textContent).toContain("api.openai.com")
    await apply()
    expect(text()).toContain(
      "Model needs 1–64 characters: letters, digits, . _ : -, starting with a letter or digit."
    )
    typeInto(field("Model"), "model-1")
    const headroom =
      container.querySelector<HTMLButtonElement>('[role="switch"]')
    act(() => headroom?.click())
    await apply()
    expect(text()).toContain("No OpenAI key is set.")
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets[2]?.provider).toStrictEqual({
      vendor: "openai",
      model: "model-1",
      headroomProxy: true,
    })
  })

  it("keeps what the input limit does behind its tip, and says there what Apple on-device adds", async () => {
    stubGate()
    await render()
    await pick("3, Extraction")
    typeInto(field("Max input tokens"), "")
    expect(text()).not.toContain("A larger request skips to the next route.")
    const tip = () => button(container, "What the input limit does")
    await click(container, "What the input limit does")
    expect(text()).toContain(
      "A larger request skips to the next route. Leave it empty for no limit."
    )
    act(() => tip().click())
    await click(container, "Apple on-device")
    await click(container, "What the input limit does")
    expect(text()).toContain(
      "With no limit set, one too long for Apple on-device goes to the next step."
    )
  })

  it("moves a bucket to Apple on-device and back to local, dropping the vendor", async () => {
    const gate = stubGate()
    await render()
    await pick("1, Summaries")
    await click(container, "Apple on-device")
    expect(container.querySelector('[role="switch"]')).toBeNull()
    await click(container, "Local")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets[0]).toStrictEqual({
      name: "Summaries",
      kinds: ["digest.summarize", "conversation.compact"],
      maxInputTokens: 8000,
      provider: "local",
      escalateTo: ["apple-on-device"],
    })
  })

  it("adds, edits, reorders and removes escalation steps within the gate's limit", async () => {
    const gate = stubGate()
    await render()
    await pick("3, Extraction")
    await click(container, "Add step")
    typeInto(field("Model"), "model-a")
    await click(container, "Add step")
    typeInto(field("Model", 1), "model-b")
    expect(button(container, "Add step").disabled).toBe(true)
    expect(button(container, "Add step").title).toBe(
      "A route takes at most 2 steps."
    )
    await click(container, "Move step 2 up")
    expect(field("Model").value).toBe("model-b")
    expect(button(container, "Move step 1 up").disabled).toBe(true)
    expect(button(container, "Move step 2 down").disabled).toBe(true)
    await click(container, "Move step 1 down")
    expect(field("Model").value).toBe("model-a")
    await click(container, "Remove step 1")
    expect(button(container, "Add step").disabled).toBe(false)
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets[2]?.escalateTo).toStrictEqual([
      { vendor: "anthropic", model: "model-b" },
    ])
  })

  it("turns a step into Apple on-device or the local model", async () => {
    const gate = stubGate()
    await render()
    await pick("3, Extraction")
    await click(container, "Add step")
    const step = container.querySelector('[aria-label="Step 1 provider"]')
    if (step === null) throw new Error("no step group")
    await click(step, "Apple on-device")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets[2]?.escalateTo).toStrictEqual([
      "apple-on-device",
    ])
  })

  it("offers no vendor, first or as a step, for a kind that stays on this Mac", async () => {
    stubGate()
    await render()
    await pick("2, Private asks")
    expect(button(container, "Vendor").disabled).toBe(true)
    await click(container, "Add step")
    const step = container.querySelector('[aria-label="Step 1 provider"]')
    if (step === null) throw new Error("no step group")
    expect(button(step, "Vendor").disabled).toBe(true)
    expect(button(step, "Apple on-device").getAttribute("aria-pressed")).toBe(
      "true"
    )
  })

  it("offers Lumo alone for Proton mail summaries, says what leaves, and signs the source", async () => {
    const gate = stubGate(emptyRoutes, {
      "GET /inference/capabilities": () =>
        json(200, { ...capabilities, remoteEligibleKinds: ["ask.plan"] }),
    })
    await render()
    await click(container, "Add route")
    typeInto(field("Name"), "Proton mail")
    await click(container, "Summaries")
    expect(text()).not.toContain("Sends mail from Proton Mail only")
    await click(container, "Vendor")
    await openVendors()
    expect(vendorChoices().map((item) => item.textContent)).toEqual(["Lumo"])
    await chooseVendor("Lumo")
    expect(text()).toContain("Sends mail from Proton Mail only")
    expect(text()).toContain("Headroom cannot reach Lumo.")
    // A second kind would widen what the signature covers, so none can join it.
    expect(button(container, "Planning a search").disabled).toBe(true)
    expect(button(container, "Answering questions").disabled).toBe(true)
    typeInto(field("Model"), "lumo-example")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets).toStrictEqual([
      {
        name: "Proton mail",
        kinds: ["digest.summarize"],
        sources: ["proton-mail"],
        provider: { vendor: "lumo", model: "lumo-example" },
      },
    ])
  })

  it("drops unapplied edits on Discard", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Changed")
    await click(container, "Discard")
    expect(field("Name").value).toBe("Summaries")
    expect(bar()).toBeNull()
  })

  it("drops a new bucket on Discard and opens the first one", async () => {
    stubGate()
    await render()
    await click(container, "Add route")
    expect(text()).toContain("Route 4 of 4")
    expect(has(container, "Delete route")).toBe(false)
    await click(container, "Discard")
    expect(field("Name").value).toBe("Summaries")
  })

  it("discards an opened bucket on a phone back to the list", async () => {
    stubGate()
    await render(true)
    await pick("1, Summaries")
    typeInto(field("Name"), "Changed")
    await click(container, "Discard")
    expect(text()).not.toContain("Kinds of work")
    expect(bucketNames()[0]).toBe("Route 1, Summaries")
  })
})

describe("the list", () => {
  it("adds a bucket, and stops at the gate's maximum", async () => {
    const gate = stubGate()
    await render()
    await click(container, "Add route")
    typeInto(field("Name"), "Fresh intents")
    await click(container, "Turning requests into steps")
    await apply()
    expect(bucketNames()).toHaveLength(4)
    expect(button(container, "Add route").disabled).toBe(true)
    expect(button(container, "Add route").title).toBe(
      "There is room for 4 routes."
    )
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets.map((b) => b.name)).toStrictEqual([
      "Summaries",
      "Private asks",
      "Extraction",
      "Fresh intents",
    ])
  })

  it("applies a new bucket on a phone and returns to the list", async () => {
    stubGate()
    await render(true)
    await click(container, "Add route")
    typeInto(field("Name"), "Fresh")
    await click(container, "Turning requests into steps")
    await apply()
    expect(bucketNames()).toHaveLength(4)
    expect(text()).not.toContain("Kinds of work")
  })

  it("deletes a bucket on a tap that says what goes", async () => {
    const gate = stubGate()
    await render()
    await pick("2, Private asks")
    await click(container, "Delete route")
    expect(bucketNames()).toStrictEqual([
      "Route 1, Summaries",
      "Route 2, Extraction",
    ])
    expect(field("Name").value).toBe("Extraction")
    await click(container, "Review and save")
    await waitFor(() => text().includes("Remove these routes?"))
    expect(text()).toContain("Private asks (removed)")
    await click(document.body, "Remove these routes")
    await waitFor(() => !text().includes("Remove these routes?"))
    await settle()
    const [sent] = calls(gate, "/control/narrow")
    expect(sent?.body).toMatchObject({
      target: "inference-routes",
      value: { buckets: [{ name: "Summaries" }, { name: "Extraction" }] },
    })
    expect(calls(gate, "/inference/routes/prepare")).toHaveLength(0)
    expect(bar()).toBeNull()
  })

  it("deletes the last bucket and shows the empty state", async () => {
    stubGate({ buckets: routes.buckets.slice(2) })
    await render()
    await click(container, "Delete route")
    expect(text()).toContain("Everything runs on this Mac")
    await click(container, "Discard")
    expect(bucketNames()).toHaveLength(1)
  })

  it("reorders with the arrows, and not past either end", async () => {
    const gate = stubGate()
    await render()
    expect(button(container, "Move Summaries up").disabled).toBe(true)
    expect(button(container, "Move Extraction down").disabled).toBe(true)
    await click(container, "Move Private asks up")
    expect(bucketNames()).toStrictEqual([
      "Route 1, Private asks",
      "Route 2, Summaries",
      "Route 3, Extraction",
    ])
    expect(bar()?.textContent).toContain("2 routes edited")
    await click(container, "Move Summaries down")
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets.map((b) => b.name)).toStrictEqual([
      "Private asks",
      "Extraction",
      "Summaries",
    ])
  })

  it("reorders with Alt and the arrow keys, ignoring them at the ends and without Alt", async () => {
    stubGate()
    await render()
    const key = async (name: string, init: KeyboardEventInit) => {
      await act(async () => {
        button(container, name).dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            ...init,
          })
        )
        await tick(10)
      })
    }
    await key("Route 1, Summaries", { key: "ArrowUp", altKey: true })
    await key("Route 3, Extraction", { key: "ArrowDown", altKey: true })
    await key("Route 2, Private asks", { key: "ArrowDown" })
    await key("Route 2, Private asks", { key: "Enter", altKey: true })
    expect(bar()).toBeNull()
    await key("Route 2, Private asks", { key: "ArrowDown", altKey: true })
    expect(bucketNames()[2]).toBe("Route 3, Private asks")
    await key("Route 3, Private asks", { key: "ArrowUp", altKey: true })
    expect(bucketNames()[1]).toBe("Route 2, Private asks")
    expect(bar()).toBeNull()
  })

  it("discards every edit from the bar", async () => {
    stubGate()
    await render()
    await click(container, "Move Private asks up")
    typeInto(field("Name"), "Other")
    await apply()
    expect(bar()?.textContent).toContain("2 routes edited")
    await click(bar() as ParentNode, "Discard")
    expect(bar()).toBeNull()
    expect(bucketNames()).toStrictEqual([
      "Route 1, Summaries",
      "Route 2, Private asks",
      "Route 3, Extraction",
    ])
    expect(field("Name").value).toBe("Summaries")
  })

  it("flags a vendor bucket whose key is not set, with where it falls to", async () => {
    stubGate(routes, {
      "GET /inference/capabilities": () =>
        json(200, withKey("anthropic", false)),
    })
    await render()
    expect(text()).toContain("No Anthropic key. Skips to step 1.")
  })
})

describe("signing the list", () => {
  it("shows the gate's reason on a refusal and signs again on Retry", async () => {
    let refuse = true
    const gate = stubGate(routes, {
      "POST /inference/routes/complete": () =>
        refuse
          ? json(403, { code: "verification_failed", message: "Bad signature" })
          : json(200, { saved: true }),
    })
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Not saved: your passkey was not accepted. Nothing changed."
    )
    expect(bar()?.textContent).toContain("1 route edited")
    refuse = false
    await click(container, "Retry")
    await sign()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(text()).toContain("Routes saved.")
    expect(calls(gate, "/inference/routes/complete")).toHaveLength(2)
  })

  it("passes on the gate's own words when it prepares nothing", async () => {
    stubGate(routes, {
      "POST /inference/routes/prepare": () =>
        json(400, {
          code: "invalid_request",
          message: "Too many buckets for this gate.",
        }),
    })
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click(container, "Review and save")
    await waitFor(() => container.querySelector('[role="alert"]') !== null)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Not saved: Too many buckets for this gate. Nothing changed."
    )
    expect(prompting()).toBe(false)
  })

  it("keeps the edit over the list in force when that one changed somewhere else, and signs against it", async () => {
    const elsewhere: GateInferenceRoutes = {
      buckets: routes.buckets.slice(0, 2),
    }
    const lists = [routes, elsewhere]
    const answers = [
      () => json(409, { code: "stale", message: "changed" }),
      (call: Call) => json(200, routesPrepared(sentRoutes(call.body))),
    ]
    const gate = stubGate(routes, {
      "GET /inference/routes": () => json(200, lists.shift() ?? elsewhere),
      "POST /inference/routes/prepare": (call) =>
        (answers.shift() ?? (() => json(500, {})))(call),
    })
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click(container, "Review and save")
    await waitFor(() => container.querySelector('[role="alert"]') !== null)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The routes changed somewhere else, so nothing was saved. Look at your change again."
    )
    // The route that was taken away meanwhile would come back, and the bar counts it.
    expect(bar()?.textContent).toContain("2 routes edited")
    await click(container, "Review and save")
    await waitFor(prompting)
    expect(text()).toContain("Added: Local model")
    await sign()
    expect(
      calls(gate, "/inference/routes/prepare").map((call) => call.body)
    ).toMatchObject([
      { replaces: settingHash(routes) },
      { replaces: settingHash(elsewhere) },
    ])
    expect(text()).toContain("Routes saved.")
  })

  it("leaves the list edited and says nothing when the passkey prompt is cancelled", async () => {
    const gate = stubGate()
    stubPasskey(() => Promise.resolve(null))
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(calls(gate, "/inference/routes/complete")).toHaveLength(0)
    expect(bar()?.textContent).toContain("1 route edited")
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it("sends the owner to sign in again when the session ends while saving", async () => {
    stubGate(routes, { "POST /inference/routes/complete": () => json(401, {}) })
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(router.push).toHaveBeenCalledWith(
      "/unlock?next=%2Fadmin%2Finference&expired=1"
    )
  })

  it("does not call the saved list live once it is edited again", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(text()).toContain("Routes saved.")
    await click(container, "Move Private asks up")
    expect(text()).not.toContain("Routes saved.")
  })
})

describe("vendor keys", () => {
  const card = () => {
    const found = container.querySelector('[aria-label="Vendor keys"]')
    if (found === null) throw new Error("no key card")
    return found
  }
  const keyField = () =>
    container.querySelector<HTMLInputElement>('input[type="password"]')

  it("lists each vendor's host and whether a key is set", async () => {
    stubGate()
    await render()
    expect(card().textContent).toContain("api.anthropic.com")
    expect(has(card(), "Replace Anthropic key")).toBe(true)
    expect(has(card(), "Remove Anthropic key")).toBe(true)
    expect(has(card(), "Set OpenAI key")).toBe(true)
    expect(has(card(), "Set Gemini key")).toBe(true)
  })

  it("sets a key: sent only with the signed approval, never shown, and the card refreshes", async () => {
    let set = false
    const gate = stubGate(routes, {
      "GET /inference/capabilities": () => json(200, withKey("openai", set)),
      "POST /inference/keys/set": () => {
        set = true
        return json(200, { vendor: "openai", action: "set" })
      },
    })
    await render()
    await click(card(), "Set OpenAI key")
    const typed = keyField()
    if (typed === null) throw new Error("no key field")
    expect(typed.type).toBe("password")
    expect(typed.autocomplete).toBe("new-password")
    typeInto(typed, KEY)
    await act(async () => {
      button(card(), "Save key").click()
      await tick(10)
    })
    await sign()
    expect(calls(gate, "/inference/keys/prepare")[0]?.body).toStrictEqual({
      vendor: "openai",
      action: "set",
    })
    expect(
      JSON.stringify(calls(gate, "/inference/keys/prepare"))
    ).not.toContain(KEY)
    expect(calls(gate, "/inference/keys/set")[0]?.body).toMatchObject({
      vendor: "openai",
      key: KEY,
      authorization: { id: "control-1", assertion: FAKE_ASSERTION },
    })
    expect(card().textContent).toContain("OpenAI key saved.")
    expect(card().textContent).not.toContain(KEY)
    expect(document.body.innerHTML).not.toContain(KEY)
    expect(typed.value).toBe("")
    expect(keyField()).toBeNull()
    expect(has(card(), "Replace OpenAI key")).toBe(true)
  })

  it("refuses a key that is too short without asking the gate", async () => {
    const gate = stubGate()
    await render()
    await click(card(), "Replace Anthropic key")
    const typed = keyField()
    if (typed === null) throw new Error("no key field")
    // What to know before signing a key away is on the page, not behind a tip.
    expect(card().textContent).toContain("It is not shown again.")
    typeInto(typed, "short")
    await act(async () => {
      button(card(), "Save key").click()
      await tick(10)
    })
    expect(card().textContent).toContain(
      "A key is 8–512 printable characters with no spaces."
    )
    expect(calls(gate, "/inference/keys/prepare")).toHaveLength(0)
  })

  it("clears the field and says why when the gate refuses the key", async () => {
    stubGate(routes, {
      "POST /inference/keys/set": () =>
        json(403, { code: "verification_failed", message: "Bad signature" }),
    })
    await render()
    await click(card(), "Set Gemini key")
    const typed = keyField()
    if (typed === null) throw new Error("no key field")
    typeInto(typed, KEY)
    await act(async () => {
      button(card(), "Save key").click()
      await tick(10)
    })
    await sign()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Key not saved: your passkey was not accepted. The field is cleared; type it again."
    )
    expect(keyField()?.value).toBe("")
    expect(document.body.innerHTML).not.toContain(KEY)
  })

  it("says nothing was saved when the passkey prompt is cancelled", async () => {
    const gate = stubGate()
    stubPasskey(() => Promise.resolve(null))
    await render()
    await click(card(), "Set OpenAI key")
    const typed = keyField()
    if (typed === null) throw new Error("no key field")
    typeInto(typed, KEY)
    await act(async () => {
      button(card(), "Save key").click()
      await tick(10)
    })
    await sign()
    expect(card().textContent).toContain("Cancelled. Nothing was saved.")
    expect(calls(gate, "/inference/keys/set")).toHaveLength(0)
  })

  it("closes the key form on Cancel", async () => {
    stubGate()
    await render()
    await click(card(), "Set OpenAI key")
    expect(keyField()).not.toBeNull()
    await click(card(), "Cancel")
    expect(keyField()).toBeNull()
  })

  it("removes a key on a tap", async () => {
    let set = true
    const gate = stubGate(routes, {
      "GET /inference/capabilities": () => json(200, withKey("anthropic", set)),
      "POST /inference/keys/remove": () => {
        set = false
        return json(200, { vendor: "anthropic", action: "remove" })
      },
    })
    await render()
    await click(card(), "Remove Anthropic key")
    await confirmRemoval()
    expect(calls(gate, "/inference/keys/remove")[0]?.body).toMatchObject({
      vendor: "anthropic",
    })
    expect(calls(gate, "/inference/keys/prepare")).toHaveLength(0)
    expect(card().textContent).toContain("Anthropic key removed.")
    expect(has(card(), "Set Anthropic key")).toBe(true)
    expect(text()).toContain("No Anthropic key. Skips to step 1.")
  })

  it("says so when a removal is refused", async () => {
    stubGate(routes, {
      "POST /inference/keys/remove": () =>
        json(503, { code: "unavailable", message: "The vault is locked." }),
    })
    await render()
    await click(card(), "Remove Anthropic key")
    await confirmRemoval()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Key not removed: The vault is locked."
    )
  })

  it("asks to reload when the key saved but the card could not be refreshed", async () => {
    let reads = 0
    stubGate(routes, {
      "GET /inference/capabilities": () =>
        ++reads === 1 ? json(200, capabilities) : json(500, {}),
    })
    await render()
    await click(card(), "Remove Anthropic key")
    await confirmRemoval()
    expect(card().textContent).toContain(
      "Anthropic key removed. Open this again to see its state."
    )
  })

  /** Presses "Set key" beside the note that names what is missing. */
  const setMissingKey = () =>
    act(async () => {
      const note = [...container.querySelectorAll('[role="status"]')].find(
        (one) => one.textContent?.includes("key is set.")
      )
      const button = note?.parentElement?.querySelector("button")
      expect(button?.textContent).toBe("Set key")
      button?.click()
      await tick(10)
    })

  it("opens the key form from the editor's missing-key note", async () => {
    stubGate()
    await render()
    await pick("3, Extraction")
    await click(container, "Vendor")
    await openVendors()
    await chooseVendor("Gemini")
    await setMissingKey()
    expect(container.textContent).toContain("New Gemini key")
  })

  it("names the next step in the missing-key note of a step", async () => {
    stubGate()
    await render()
    await pick("3, Extraction")
    await click(container, "Add step")
    await openVendors()
    await chooseVendor("OpenAI")
    expect(text()).toContain(
      "No OpenAI key is set. Requests fall through to the next step until you set one."
    )
  })

  it("keeps the key card on screen on a phone once a key form is open", async () => {
    stubGate()
    await render(true)
    await pick("3, Extraction")
    await click(container, "Vendor")
    await openVendors()
    await chooseVendor("OpenAI")
    await setMissingKey()
    expect(keyField()).not.toBeNull()
    expect(text()).toContain("Vendor keys")
  })
})

describe("an unsigned list", () => {
  const reopen = async () => {
    act(() => root.unmount())
    root = createRoot(container)
    await render()
  }

  it("is still there, still unsigned, after the card closes and opens again", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await reopen()
    expect(bucketNames()[0]).toBe("Route 1, Digests")
    expect(bar()?.textContent).toContain("1 route edited.")
  })

  it("is gone after Discard", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click(bar() as ParentNode, "Discard")
    await reopen()
    expect(bucketNames()[0]).toBe("Route 1, Summaries")
    expect(bar()).toBeNull()
  })

  it("is not laid over a list that changed meanwhile", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    act(() => root.unmount())
    root = createRoot(container)
    stubGate({ buckets: routes.buckets.slice(1) })
    await render()
    expect(bucketNames()).toStrictEqual([
      "Route 1, Private asks",
      "Route 2, Extraction",
    ])
    expect(bar()).toBeNull()
  })

  it("asks the browser before a reload only while the list is unsigned", async () => {
    stubGate()
    await render()
    const before = () => {
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(before()).toBe(false)
    typeInto(field("Name"), "Digests")
    await apply()
    expect(before()).toBe(true)
    await click(bar() as ParentNode, "Discard")
    expect(before()).toBe(false)
  })
})
