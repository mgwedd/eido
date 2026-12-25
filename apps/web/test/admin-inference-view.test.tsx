// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { GateInferenceRoutes } from "@eido/schemas"
import { AdminInferenceView } from "../components/admin-inference-view"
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
  withKey,
} from "./fixtures/inference"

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
      json(200, routesPrepared(call.body as GateInferenceRoutes)),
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
  await click(container, `Bucket ${name}`)
}

const bucketNames = () =>
  [...container.querySelectorAll('section[aria-label="Buckets"] ol > li')]
    .map((li) => li.querySelector("button[aria-label^='Bucket ']"))
    .filter((b) => b !== null)
    .map((b) => b.getAttribute("aria-label"))

const bar = () => container.querySelector('[aria-label="Unsaved changes"]')
const calls = (gate: { calls: Call[] }, path: string) =>
  gate.calls.filter((c) => c.path === path)

async function apply() {
  await click(container, "Apply to list")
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
      "Bucket 1, Summaries",
      "Bucket 2, Private asks",
      "Bucket 3, Extraction",
    ])
    expect(field("Name").value).toBe("Summaries")
    expect(field("Max input tokens").value).toBe("8000")
    expect(field("Model").value).toBe("claude-example-1")
    expect(bar()).toBeNull()
    expect(text()).toContain("No bucket matches → Local model")
  })

  it("shows the empty state and lets the first bucket be added", async () => {
    stubGate(emptyRoutes)
    await render()
    expect(text()).toContain("Everything runs on this Mac")
    await click(container, "Add bucket")
    expect(field("Name").value).toBe("")
    expect(text()).toContain("Bucket 1 of 1")
    expect(text()).toContain("Task kinds")
  })

  it("says when the gate cannot be reached and reads again on Retry", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("down")))
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Can't reach the gate"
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
      "Could not read the routing list from the gate."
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
    expect(container.textContent).not.toContain("Task kinds")
    expect(text()).toContain("Vendor keys")
    await pick("2, Private asks")
    expect(field("Name").value).toBe("Private asks")
    expect(has(container, "Add bucket")).toBe(false)
    await click(container, "Buckets")
    expect(bucketNames()).toHaveLength(3)
    expect(text()).not.toContain("Task kinds")
  })
})

describe("editing a bucket", () => {
  it("renames a bucket and signs the whole list", async () => {
    const gate = stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    expect(bar()?.textContent).toContain(
      "1 bucket edited. Not live until saved."
    )
    expect(bucketNames()[0]).toBe("Bucket 1, Digests")
    await click(container, "Review and save")
    await waitFor(prompting)
    expect(text()).toContain("Replace the routing list with 3 buckets")
    expect(text()).toContain("Summaries")
    expect(text()).toContain("Buckets after")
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
    expect(text()).toContain("Routing saved. It applies to the next request.")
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
    expect(text()).toContain("Another bucket already has this name.")
  })

  it("keeps a local-only kind from a vendor, and leaves a kind another bucket holds open", async () => {
    stubGate()
    await render()
    const chip = (kind: string) => button(container, kind)
    // Summaries holds a vendor, so only remote-eligible kinds are open to it.
    expect(chip("ask.plan").disabled).toBe(true)
    expect(chip("ask.plan").title).toBe(
      "Stays on this Mac while a vendor is in the chain."
    )
    expect(chip("extraction.fields").disabled).toBe(false)
    expect(chip("extraction.fields").title).toBe("")
    expect(chip("digest.summarize").getAttribute("aria-pressed")).toBe("true")
  })

  it("lets a later bucket take a kind an earlier one holds, and says it is a fall-through", async () => {
    const gate = stubGate()
    await render()
    expect(text()).not.toContain("Fall-through")
    expect(text()).not.toContain("also sits in")
    await pick("3, Extraction")
    await click(container, "digest.summarize")
    expect(text()).toContain(
      "digest.summarize also sits in Summaries, which comes first. This bucket takes it only when that one does not match."
    )
    await apply()
    expect(text()).not.toContain("Another bucket")
    expect(text()).toContain(
      "Fall-through for digest.summarize: used when an earlier bucket does not match."
    )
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
    await click(container, "propose.intents")
    await apply()
    await click(container, "Review and save")
    await sign()
    expect(sentList(gate).buckets[2]?.kinds).toStrictEqual([
      "extraction.fields",
      "propose.intents",
    ])
    await click(container, "extraction.fields")
    await click(container, "propose.intents")
    await apply()
    expect(text()).toContain("Pick at least one task kind.")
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
      "A bucket takes at most 2 steps."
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
    await click(container, "Add bucket")
    typeInto(field("Name"), "Proton mail")
    await click(container, "digest.summarize")
    expect(text()).not.toContain("Sends mail from Proton Mail only")
    await click(container, "Vendor")
    await openVendors()
    expect(vendorChoices().map((item) => item.textContent)).toEqual(["Lumo"])
    await chooseVendor("Lumo")
    expect(text()).toContain("Sends mail from Proton Mail only")
    expect(text()).toContain("Headroom cannot reach Lumo.")
    // A second kind would widen what the signature covers, so none can join it.
    expect(button(container, "ask.plan").disabled).toBe(true)
    expect(button(container, "ask.answer").disabled).toBe(true)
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
    await click(container, "Add bucket")
    expect(text()).toContain("Bucket 4 of 4")
    expect(has(container, "Delete bucket")).toBe(false)
    await click(container, "Discard")
    expect(field("Name").value).toBe("Summaries")
  })

  it("discards an opened bucket on a phone back to the list", async () => {
    stubGate()
    await render(true)
    await pick("1, Summaries")
    typeInto(field("Name"), "Changed")
    await click(container, "Discard")
    expect(text()).not.toContain("Task kinds")
    expect(bucketNames()[0]).toBe("Bucket 1, Summaries")
  })
})

describe("the list", () => {
  it("adds a bucket, and stops at the gate's maximum", async () => {
    const gate = stubGate()
    await render()
    await click(container, "Add bucket")
    typeInto(field("Name"), "Fresh intents")
    await click(container, "propose.intents")
    await apply()
    expect(bucketNames()).toHaveLength(4)
    expect(button(container, "Add bucket").disabled).toBe(true)
    expect(button(container, "Add bucket").title).toBe(
      "A list holds at most 4 buckets."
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
    await click(container, "Add bucket")
    typeInto(field("Name"), "Fresh")
    await click(container, "propose.intents")
    await apply()
    expect(bucketNames()).toHaveLength(4)
    expect(text()).not.toContain("Task kinds")
  })

  it("deletes a bucket on a tap that says what goes", async () => {
    const gate = stubGate()
    await render()
    await pick("2, Private asks")
    await click(container, "Delete bucket")
    expect(bucketNames()).toStrictEqual([
      "Bucket 1, Summaries",
      "Bucket 2, Extraction",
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
    await click(container, "Delete bucket")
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
      "Bucket 1, Private asks",
      "Bucket 2, Summaries",
      "Bucket 3, Extraction",
    ])
    expect(bar()?.textContent).toContain("2 buckets edited")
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
    await key("Bucket 1, Summaries", { key: "ArrowUp", altKey: true })
    await key("Bucket 3, Extraction", { key: "ArrowDown", altKey: true })
    await key("Bucket 2, Private asks", { key: "ArrowDown" })
    await key("Bucket 2, Private asks", { key: "Enter", altKey: true })
    expect(bar()).toBeNull()
    await key("Bucket 2, Private asks", { key: "ArrowDown", altKey: true })
    expect(bucketNames()[2]).toBe("Bucket 3, Private asks")
    await key("Bucket 3, Private asks", { key: "ArrowUp", altKey: true })
    expect(bucketNames()[1]).toBe("Bucket 2, Private asks")
    expect(bar()).toBeNull()
  })

  it("discards every edit from the bar", async () => {
    stubGate()
    await render()
    await click(container, "Move Private asks up")
    typeInto(field("Name"), "Other")
    await apply()
    expect(bar()?.textContent).toContain("2 buckets edited")
    await click(bar() as ParentNode, "Discard")
    expect(bar()).toBeNull()
    expect(bucketNames()).toStrictEqual([
      "Bucket 1, Summaries",
      "Bucket 2, Private asks",
      "Bucket 3, Extraction",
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
  it("shows the gate's reason on a refusal and signs again on Try again", async () => {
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
      "Not saved: the passkey signature was refused. The list is unchanged."
    )
    expect(bar()?.textContent).toContain("1 bucket edited")
    refuse = false
    await click(container, "Try again")
    await sign()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(text()).toContain("Routing saved.")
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
      "Not saved: Too many buckets for this gate. The list is unchanged."
    )
    expect(prompting()).toBe(false)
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
    expect(bar()?.textContent).toContain("1 bucket edited")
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
    expect(text()).toContain("Routing saved.")
    await click(container, "Move Private asks up")
    expect(text()).not.toContain("Routing saved.")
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
      button(card(), "Sign and save key").click()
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
    typeInto(typed, "short")
    await act(async () => {
      button(card(), "Sign and save key").click()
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
      button(card(), "Sign and save key").click()
      await tick(10)
    })
    await sign()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Key not saved: the passkey signature was refused. The field is cleared; type it again."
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
      button(card(), "Sign and save key").click()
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
      "Anthropic key removed. Reload the page to see its state."
    )
  })

  it("opens the key form from the editor's missing-key note", async () => {
    stubGate()
    await render()
    await pick("3, Extraction")
    await click(container, "Vendor")
    await openVendors()
    await chooseVendor("Gemini")
    const note = container.querySelector<HTMLElement>('[role="status"] button')
    expect(note?.textContent).toBe("Set key")
    await act(async () => {
      note?.click()
      await tick(10)
    })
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
    await act(async () => {
      container.querySelector<HTMLElement>('[role="status"] button')?.click()
      await tick(10)
    })
    expect(keyField()).not.toBeNull()
    expect(text()).toContain("Vendor keys")
  })
})

describe("leaving an unsigned list", () => {
  function link(href: string, attrs: Record<string, string> = {}) {
    const anchor = document.createElement("a")
    anchor.setAttribute("href", href)
    for (const [name, value] of Object.entries(attrs))
      anchor.setAttribute(name, value)
    container.appendChild(anchor)
    return anchor
  }

  /** Clicks, and reports whether the page stopped the click, without letting happy-dom navigate. */
  const click_ = async (anchor: HTMLElement, init: MouseEventInit = {}) => {
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ...init,
    })
    // The page's guard stops propagation, so a click that reaches the bubble phase was let through.
    let reached = false
    let stopped = false
    const observe = (seen: Event) => {
      reached = true
      stopped = seen.defaultPrevented
      seen.preventDefault()
    }
    document.addEventListener("click", observe)
    await act(async () => {
      anchor.dispatchEvent(event)
      await tick(10)
    })
    document.removeEventListener("click", observe)
    return { defaultPrevented: reached ? stopped : event.defaultPrevented }
  }

  it("asks before an in-app link is followed, and stays when told to", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    const event = await click_(link("/today"))
    expect(event.defaultPrevented).toBe(true)
    expect(text()).toContain("Leave without signing?")
    await click(document.body, "Stay")
    expect(text()).not.toContain("Leave without signing?")
    expect(router.push).not.toHaveBeenCalled()
    expect(bar()).not.toBeNull()
  })

  it("leaves with the edits dropped when told to", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    await click_(link("/today"))
    await click(document.body, "Leave")
    await settle()
    expect(router.push).toHaveBeenCalledWith("/today")
    expect(bar()).toBeNull()
    expect(bucketNames()[0]).toBe("Bucket 1, Summaries")
  })

  it("does not stop links that stay here or leave the app, or modified clicks", async () => {
    stubGate()
    await render()
    typeInto(field("Name"), "Digests")
    await apply()
    for (const [anchor, init] of [
      [link(window.location.pathname), {}],
      [link("https://example.invalid/x"), {}],
      [link("//example.invalid/x"), {}],
      [link("/today", { target: "_blank" }), {}],
      [link("/today"), { ctrlKey: true }],
      [link("/today"), { button: 1 }],
    ] as const) {
      const event = await click_(anchor, init)
      expect(event.defaultPrevented).toBe(false)
    }
    const plain = document.createElement("span")
    container.appendChild(plain)
    expect((await click_(plain)).defaultPrevented).toBe(false)
    expect(text()).not.toContain("Leave without signing?")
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
