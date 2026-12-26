// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { GateAccessRules, GateInferenceCapabilities } from "@eido/schemas"
import { AdminProvider } from "../components/admin-step-up"
import { OutsideModels } from "../components/inference-models"
import { OpenThingProvider } from "../components/things/context"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import { accessRules, accessView } from "./fixtures/access"
import {
  controlPrepared,
  fakeGate,
  json,
  type Call,
} from "./fixtures/admin-connectors"
import {
  capabilities,
  mailSummaries,
  modelNames,
  planning,
  withProvider,
} from "./fixtures/inference"
import { InCard } from "./in-card"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const router = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
}))

const KEY = "sk-example-0000-aaaa"

let container: HTMLElement
let root: Root
const open = vi.fn()

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  router.push.mockReset()
  open.mockReset()
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
async function waitFor(condition: () => boolean, what: string) {
  for (let i = 0; i < 200 && !condition(); i++) await settle()
  if (!condition()) throw new Error(`never ${what}`)
}

const text = () => document.body.textContent
const row = (party: string): HTMLElement => {
  const found = container.querySelector<HTMLElement>(`[data-model=${party}]`)
  if (found === null) throw new Error(`no row ${party}`)
  return found
}
const mark = (party: string) =>
  row(party).querySelector("[data-mark]")?.getAttribute("data-mark")
const buttons = (scope: ParentNode) =>
  [...scope.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent
  )
async function press(name: string, scope: ParentNode = document.body) {
  const found = [...scope.querySelectorAll("button")].find(
    (button) =>
      (button.getAttribute("aria-label") ?? button.textContent) === name
  )
  if (found === undefined)
    throw new Error(`no button ${name} in ${buttons(scope).join(", ")}`)
  act(() => found.click())
  await settle()
}
function typeInto(selector: string, value: string) {
  const target = container.querySelector<HTMLInputElement>(selector)
  if (target === null) throw new Error(`no field ${selector}`)
  act(() => {
    Reflect.set(HTMLInputElement.prototype, "value", value, target)
    target.dispatchEvent(new Event("input", { bubbles: true }))
  })
  return target
}
const keyField = () => container.querySelector('input[type="password"]')
const select = () =>
  container.querySelector<HTMLButtonElement>('[role="combobox"]')
/** The model the list shows as chosen, or its words for none. */
const chosen = () =>
  select()?.querySelector('[data-slot="select-value"]')?.textContent
const options = () => [
  ...document.querySelectorAll<HTMLElement>('[role="option"]'),
]
async function openList() {
  act(() => select()?.click())
  await waitFor(() => options().length > 0, "opened the list")
}
async function pick(name: string) {
  await openList()
  act(() =>
    options()
      .find((option) => option.textContent === name)
      ?.click()
  )
  await settle()
}
/** Presses a key where the focus is. */
async function type(key: string) {
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    )
  })
  await settle()
}
/** What a field is described by, as a screen reader puts it together. */
const describedBy = (field: Element | null) =>
  (field?.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent)
    .join(" ")

type Extra = Record<string, (call: Call) => Response | Promise<Response>>

/** A gate holding these providers and rules, which keeps what is changed. */
function serve(
  {
    held = capabilities,
    rules = accessRules(),
  }: { held?: GateInferenceCapabilities; rules?: GateAccessRules } = {},
  extra: Extra = {}
) {
  let now = held
  const change = (vendor: string, next: { key?: boolean; model?: string }) => {
    now = {
      ...now,
      providers: now.providers.map((provider) =>
        provider.vendor === vendor ? { ...provider, ...next } : provider
      ),
    }
  }
  const vendorOf = (call: Call) => (call.body as { vendor: string }).vendor
  const gate = fakeGate({
    "GET /inference/capabilities": () => json(200, now),
    "GET /access": () => json(200, accessView({ rules })),
    "GET /api/core/ask/readers": () => json(200, { apple: true }),
    "POST /inference/ended/dismiss": () => {
      now = { ...now, ended: [] }
      return json(200, now)
    },
    "GET /auth/step-up": () => json(200, { expiresAt: null }),
    "POST /inference/models": (call) =>
      json(200, { vendor: vendorOf(call), models: modelNames }),
    "POST /inference/model": (call) => {
      change(vendorOf(call), {
        model: (call.body as { model: string }).model,
      })
      return json(200, call.body)
    },
    "POST /inference/keys/prepare": (call) =>
      json(
        200,
        controlPrepared(`inference_key:${vendorOf(call)}`, {
          action: "inference.key.set",
          vendor: vendorOf(call),
          ...(vendorOf(call) === "gemini"
            ? { notice: "use a billing-enabled (paid tier) key" }
            : {}),
        })
      ),
    "POST /inference/keys/set": (call) => {
      change(vendorOf(call), { key: true })
      return json(200, { vendor: vendorOf(call), action: "set" })
    },
    "POST /inference/keys/remove": (call) => {
      change(vendorOf(call), { key: false })
      return json(200, { vendor: vendorOf(call), action: "remove" })
    },
    ...extra,
  })
  vi.stubGlobal("fetch", gate.fetch)
  const passkey = stubPasskey(() => Promise.resolve(new FakeCredential()))
  return {
    passkey,
    sent: (path: string) =>
      gate.calls.filter((call) => call.path === path).map((call) => call.body),
  }
}

async function show() {
  act(() =>
    root.render(
      <OpenThingProvider value={open}>
        <AdminProvider>
          <InCard>
            <OutsideModels />
          </InCard>
        </AdminProvider>
      </OpenThingProvider>
    )
  )
  await settle()
}

const opened = (party: string): GateAccessRules =>
  accessRules({
    lines: [{ party, thing: "area:email", see: 45, hide: ["numbers"] }],
  })

/** Signs what the prompt shows, and waits until it is gone. */
async function sign() {
  await waitFor(() => text().includes("Sign this change"), "asked to sign")
  await press("Sign with passkey")
  await waitFor(() => !text().includes("Sign this change"), "signed")
  await settle()
}

describe("the list", () => {
  it("says in one line each what eido can ask and what it may read", async () => {
    serve({ rules: opened("anthropic") })
    await show()
    expect(row("anthropic").textContent).toBe("AnthropicEmailChange")
    expect(mark("anthropic")).toBe("so")
    expect(row("openai").textContent).toBe("OpenAINo model chosenChange")
    expect(row("gemini").textContent).toBe("GeminiNo keySet up")
    expect(row("lumo").textContent).toBe("Proton LumoNo keySet up")
    expect(row("apple").textContent).toBe(
      "Apple’s modelNo rule lets it read anythingRules"
    )
    expect(mark("apple")).toBe("past")
    expect(text()).toContain(
      "eido asks one of these only to answer a question of yours, never in the background."
    )
  })

  it("marks one the rules opened that has no key as waiting", async () => {
    serve({ rules: opened("gemini") })
    await show()
    expect(mark("gemini")).toBe("waits")
    expect(row("gemini").textContent).toContain("No key, so eido can’t ask it")
  })

  it("opens the rules on the one pressed, with no key to set for Apple's", async () => {
    serve()
    await show()
    await press("Rules for Apple’s model")
    expect(open).toHaveBeenLastCalledWith("access", { party: "apple" })
    await press("Change Anthropic")
    await press("What it may read")
    expect(open).toHaveBeenLastCalledWith("access", { party: "anthropic" })
  })

  it("says that Apple's model waits while Eido Helper is not set up for it", async () => {
    serve(
      { rules: opened("apple") },
      { "GET /api/core/ask/readers": () => json(200, { apple: false }) }
    )
    await show()
    expect(row("apple").textContent).toBe(
      "Apple’s modelEido Helper isn’t set up for Apple’s model yetRules"
    )
    expect(mark("apple")).toBe("waits")
  })

  it("has the words on each button in the button's name", async () => {
    serve()
    await show()
    const named = [
      ...container.querySelectorAll("[data-model] button[aria-label]"),
    ].filter((button) => button.textContent !== "")
    expect(named).toHaveLength(5)
    for (const button of named)
      expect(button.getAttribute("aria-label")).toContain(button.textContent)
  })

  it("reads again on Retry, and sends the owner to sign in when the session ended", async () => {
    let status = 500
    serve({}, { "GET /access": () => json(status, accessView()) })
    await show()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The other models could not be read."
    )
    status = 200
    await press("Retry")
    expect(row("anthropic").textContent).toContain("Anthropic")
    status = 401
    act(() => root.render(null))
    await show()
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining("/unlock"))
  })
})

describe("routes that stopped", () => {
  it("are named, with where they went and the way to make a rule", async () => {
    serve({ held: { ...capabilities, ended: [planning, mailSummaries] } })
    await show()
    const notice = container.querySelector('[data-slot="alert"]')
    expect(notice?.getAttribute("role")).toBe("status")
    expect(notice?.textContent).toContain("2 of your old routes stopped")
    expect(
      [...(notice?.querySelectorAll("li") ?? [])].map((one) => one.textContent)
    ).toEqual([
      "“Planning” sent questions to OpenAI and Anthropic.",
      "“Mail summaries” sent Proton mail to Proton Lumo to be summed up.",
    ])
    await press("Make a rule")
    // Three providers, so none is picked for the owner: it opens on the usual rule, and not on new
    // defaults that wait for an answer.
    expect(open).toHaveBeenLastCalledWith("access", {
      thing: "area:email",
      party: "claude",
    })
  })

  it("that all went to one provider open its rules", async () => {
    serve({ held: { ...capabilities, ended: [mailSummaries] } })
    await show()
    await press("Make a rule")
    expect(open).toHaveBeenLastCalledWith("access", { party: "lumo" })
  })

  it("stay named until the owner has read it, whatever rules there are", async () => {
    const { sent } = serve({
      held: { ...capabilities, ended: [mailSummaries] },
      rules: opened("lumo"),
    })
    await show()
    expect(container.querySelector('[data-slot="alert"]')).not.toBeNull()
    await press("Got it")
    expect(sent("/inference/ended/dismiss")).toEqual([{}])
    expect(container.querySelector('[data-slot="alert"]')).toBeNull()
    // The gate keeps it so.
    act(() => root.render(null))
    await show()
    expect(container.querySelector('[data-slot="alert"]')).toBeNull()
  })

  const alone = () =>
    serve({ held: { ...capabilities, ended: [mailSummaries] } })
  const gotIt = () => {
    const found = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Got it"
    )
    if (found === undefined) throw new Error("no Got it")
    return found
  }

  it("say that they are put away, and leave the focus on what stands there now", async () => {
    alone()
    await show()
    act(() => gotIt().focus())
    await press("Got it")
    expect(
      [...container.querySelectorAll('[role="status"]')].map(
        (one) => one.textContent
      )
    ).toContain("Your old routes are put away.")
    // The row and not its button, which a held press would go on to.
    const focused = document.activeElement
    expect(focused?.tagName).toBe("LI")
    expect(
      focused?.querySelector('[aria-label="Change Anthropic"]')
    ).not.toBeNull()
  })

  it("take no focus from what the owner went on to meanwhile", async () => {
    let answer: (response: Response) => void = () => undefined
    serve(
      { held: { ...capabilities, ended: [mailSummaries] } },
      {
        "POST /inference/ended/dismiss": () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      }
    )
    const elsewhere = document.createElement("button")
    document.body.appendChild(elsewhere)
    try {
      await show()
      act(() => gotIt().focus())
      await press("Got it")
      // While it saves the button keeps the focus, though it is off.
      expect(document.activeElement).toBe(gotIt())
      expect(gotIt().disabled).toBe(false)
      expect(gotIt().getAttribute("aria-disabled")).toBe("true")
      act(() => elsewhere.focus())
      act(() => answer(json(200, capabilities)))
      await settle()
      expect(text()).toContain("Your old routes are put away.")
      expect(document.activeElement).toBe(elsewhere)
    } finally {
      elsewhere.remove()
    }
  })

  it("stay named, with the reason, when the gate did not put them away", async () => {
    serve(
      { held: { ...capabilities, ended: [mailSummaries] } },
      {
        "POST /inference/ended/dismiss": () =>
          json(500, { code: "unavailable", message: "The gate is busy." }),
      }
    )
    await show()
    await press("Got it")
    const notice = container.querySelector('[data-slot="alert"]')
    expect(notice?.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not put this away: The gate is busy."
    )
    expect(buttons(notice ?? document)).toContain("Got it")
  })

  it("leave no notice when there are none", async () => {
    serve()
    await show()
    expect(container.querySelector('[data-slot="alert"]')).toBeNull()
  })
})

describe("the model of a provider", () => {
  it("is picked from the provider's own list, with no passkey", async () => {
    const { sent, passkey } = serve({ rules: opened("openai") })
    await show()
    await press("Change OpenAI")
    expect(sent("/inference/models")).toEqual([{ vendor: "openai" }])
    expect(chosen()).toBe("Pick a model")
    await openList()
    expect(options().map((one) => one.textContent)).toEqual(modelNames)
    act(() => options()[1]?.click())
    await settle()
    expect(sent("/inference/model")).toEqual([
      { vendor: "openai", model: "example-small-1" },
    ])
    expect(passkey).not.toHaveBeenCalled()
    expect(text()).toContain("Model saved: example-small-1.")
    expect(row("openai").textContent).toMatch(/^OpenAIEmail/)
    expect(chosen()).toBe("example-small-1")
  })

  it("is not saved by a letter or an arrow key, only by a pick", async () => {
    const { sent } = serve()
    await show()
    await press("Change Anthropic")
    // Focused, the closed list knows its models, and a letter on it picks the next match.
    act(() => select()?.focus())
    await waitFor(() => options().length > 0, "read its models")
    await type("e")
    await type("ArrowDown")
    await type("ArrowDown")
    expect(chosen()).toBe("example-large-1")
    expect(sent("/inference/model")).toEqual([])
  })

  it("keeps the focus on the list while it is saved, and takes no second pick", async () => {
    let answer: (response: Response) => void = () => undefined
    const { sent } = serve(
      {},
      {
        "POST /inference/model": () =>
          new Promise<Response>((resolve) => {
            answer = resolve
          }),
      }
    )
    await show()
    await press("Change Anthropic")
    await pick("example-small-1")
    expect(select()?.getAttribute("aria-busy")).toBe("true")
    expect(select()?.disabled).toBe(false)
    act(() => select()?.focus())
    expect(document.activeElement).toBe(select())
    act(() => select()?.click())
    await settle()
    act(() => options()[0]?.click())
    await type("Escape")
    expect(sent("/inference/model")).toHaveLength(1)
    await act(async () => {
      answer(json(200, { vendor: "anthropic", model: "example-small-1" }))
      await Promise.resolve()
    })
    await settle()
    expect(select()?.getAttribute("aria-busy")).toBe("false")
    expect(document.activeElement).toBe(select())
  })

  it("that the provider no longer lists still shows as the one in use", async () => {
    serve({
      held: withProvider("anthropic", { key: true, model: "example-old-0" }),
    })
    await show()
    await press("Change Anthropic")
    expect(chosen()).toBe("example-old-0")
    await openList()
    expect(options().map((one) => one.textContent)).toEqual([
      "example-old-0",
      ...modelNames,
    ])
  })

  it("cannot be typed when the list cannot be read: it says why, and reads it again", async () => {
    let status = 502
    serve(
      {},
      {
        "POST /inference/models": () =>
          status === 200
            ? json(200, { vendor: "anthropic", models: modelNames })
            : json(status, {
                code: "unavailable",
                message: "the provider did not list its models",
              }),
      }
    )
    await show()
    await press("Change Anthropic")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not read the list of models: the provider did not list its models."
    )
    expect(row("anthropic").textContent).toContain("Chosen: example-large-1")
    expect(container.querySelector("input")).toBeNull()
    status = 200
    await press("Retry")
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(chosen()).toBe("example-large-1")
  })

  it("says that the provider refused the key, with the way to add it again", async () => {
    serve(
      {},
      {
        "POST /inference/models": () =>
          json(502, {
            code: "remote_failed",
            reason: "key_refused",
            message: "the provider refused the key",
          }),
      }
    )
    await show()
    await press("Change Anthropic")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Anthropic refused this key. Add it again."
    )
    await press("Replace key")
    expect(keyField()).not.toBeNull()
  })

  it("that is not saved says why on the list too, and the one in use stays", async () => {
    serve(
      {},
      {
        "POST /inference/model": () =>
          json(503, { code: "unavailable", message: "The vault is locked." }),
      }
    )
    await show()
    await press("Change Anthropic")
    await pick("example-small-1")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Model not saved: The vault is locked."
    )
    expect(describedBy(select())).toBe("Model not saved: The vault is locked.")
    expect(select()?.getAttribute("aria-invalid")).toBe("true")
    expect(chosen()).toBe("example-large-1")
  })
})

describe("the key of a provider", () => {
  it("is sent only with the signed approval, never shown, and then the model can be picked", async () => {
    const { sent } = serve()
    await show()
    await press("Set up Gemini")
    expect(select()).toBeNull()
    const typed = typeInto('input[type="password"]', KEY)
    // A browser fills no saved login into a new password.
    expect(typed.autocomplete).toBe("new-password")
    // What to know before signing a key away is on the page, not behind a tip.
    expect(row("gemini").textContent).toContain("It is not shown again.")
    await press("Save key")
    await waitFor(
      () => text().includes("Use a billing-enabled (paid tier) key"),
      "said which key to use"
    )
    await sign()
    expect(sent("/inference/keys/prepare")).toEqual([
      { vendor: "gemini", action: "set" },
    ])
    expect(sent("/inference/keys/set")).toMatchObject([
      {
        vendor: "gemini",
        key: KEY,
        authorization: { id: "control-1", assertion: FAKE_ASSERTION },
      },
    ])
    expect(row("gemini").textContent).toContain("Gemini key saved.")
    expect(document.body.innerHTML).not.toContain(KEY)
    expect(typed.value).toBe("")
    expect(keyField()).toBeNull()
    expect(chosen()).toBe("Pick a model")
  })

  it("that is too short is not sent, and Cancel closes the part", async () => {
    const { sent } = serve()
    await show()
    await press("Set up Gemini")
    typeInto('input[type="password"]', "short")
    await press("Save key")
    expect(row("gemini").querySelector('[role="alert"]')?.textContent).toBe(
      "A key is 8–512 printable characters with no spaces."
    )
    expect(describedBy(keyField())).toBe(
      "It is not shown again. A key is 8–512 printable characters with no spaces."
    )
    expect(document.activeElement).toBe(keyField())
    expect(sent("/inference/keys/prepare")).toEqual([])
    await press("Cancel")
    expect(keyField()).toBeNull()
  })

  it("can be replaced, which reads the list again", async () => {
    const { sent } = serve()
    await show()
    await press("Change Anthropic")
    await press("Replace key")
    await press("Cancel")
    expect(keyField()).toBeNull()
    await press("Replace key")
    typeInto('input[type="password"]', KEY)
    const before = sent("/inference/models").length
    await press("Save key")
    await sign()
    expect(sent("/inference/models")).toHaveLength(before + 1)
    expect(row("anthropic").textContent).toContain("Anthropic key saved.")
  })

  it("that is refused leaves an empty field and the reason", async () => {
    serve(
      {},
      {
        "POST /inference/keys/set": () =>
          json(403, { code: "verification_failed", message: "Bad signature" }),
      }
    )
    await show()
    await press("Set up Gemini")
    const typed = typeInto('input[type="password"]', KEY)
    await press("Save key")
    await sign()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Key not saved: your passkey was not accepted."
    )
    expect(describedBy(keyField())).toContain(
      "Key not saved: your passkey was not accepted."
    )
    expect(typed.value).toBe("")
  })

  it("stays as it was when the passkey prompt is cancelled", async () => {
    const { sent } = serve()
    stubPasskey(() => Promise.resolve(null))
    await show()
    await press("Set up Gemini")
    typeInto('input[type="password"]', KEY)
    await press("Save key")
    await sign()
    expect(row("gemini").textContent).toContain("Cancelled. Nothing changed.")
    expect(sent("/inference/keys/set")).toEqual([])
  })

  it("goes on a tap, and the row says so though the next read fails", async () => {
    let reads = 0
    const { sent, passkey } = serve(
      {},
      {
        "GET /inference/capabilities": () =>
          ++reads === 1 ? json(200, capabilities) : json(500, {}),
      }
    )
    await show()
    await press("Change Anthropic")
    await press("Remove key")
    await waitFor(
      () => text().includes("Remove the Anthropic key?"),
      "asked to remove"
    )
    await press("Remove the Anthropic key")
    await waitFor(
      () => !text().includes("Remove the Anthropic key?"),
      "removed"
    )
    await settle()
    expect(sent("/inference/keys/remove")).toEqual([{ vendor: "anthropic" }])
    expect(passkey).not.toHaveBeenCalled()
    expect(row("anthropic").textContent).toMatch(/^AnthropicNo key/)
    expect(row("anthropic").textContent).toContain("Anthropic key removed.")
  })
})
