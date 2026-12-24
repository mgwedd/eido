// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { QueueView } from "../components/queue-view"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
  })
)

const PAYLOAD = JSON.stringify({
  args: { body: "Hello", subject: "Re: quote", to: ["x@example.invalid"] },
  kind: "email.reply",
})
const HASH = createHash("sha256").update(PAYLOAD).digest("hex")
const intents = ["intent-a", "intent-b", "intent-c"].map((id) => ({
  id,
  kind: "email.reply",
  tier: "approval",
  state: "pending",
  origin: "reactive",
  createdAt: "2026-10-17T10:00:00.000Z",
}))

const calls: string[] = []
const roots: Root[] = []

function mount(): void {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => {
    root.render(<QueueView />)
  })
}

function stubGate(waiting: unknown[]) {
  calls.length = 0
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url.endsWith("/approvals"))
        return Promise.resolve(Response.json({ intents: waiting }))
      if (url.endsWith("/nonce"))
        return Promise.resolve(
          Response.json({
            intentId: url.split("/").at(-2),
            kind: "email.reply",
            origin: "reactive",
            state: "pending",
            payload: PAYLOAD,
            payloadHash: HASH,
            nonce: "n".repeat(43),
            documentIds: [],
            rationale: "Note.",
          })
        )
      if (url.endsWith("/history"))
        return Promise.resolve(Response.json({ intentId: "x", entries: [] }))
      return Promise.resolve(
        Response.json({ intentId: "intent-a", state: "rejected" })
      )
    })
  )
}

async function settle() {
  for (let step = 0; step < 10; step += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
}

async function render(waiting: unknown[] = intents) {
  stubGate(waiting)
  mount()
  await settle()
}

async function press(
  key: string,
  target: HTMLElement = document.body,
  init: KeyboardEventInit = {}
) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      })
    )
  })
  await settle()
}

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith(label)
  )
  if (!button) throw new Error(`no "${label}" button`)
  act(() => button.click())
  await settle()
}

const openRow = () =>
  document
    .querySelector('[data-queue-row][aria-expanded="true"]')
    ?.getAttribute("data-queue-row")

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  vi.unstubAllGlobals()
  signApproval.mockReset()
  document.body.innerHTML = ""
})

describe("Queue shortcuts", () => {
  test("j moves to the next intent and k back, stopping at both ends", async () => {
    await render()
    expect(openRow()).toBe("intent-a")
    await press("k")
    expect(openRow()).toBe("intent-a")
    await press("j")
    expect(openRow()).toBe("intent-b")
    await press("j")
    await press("j")
    expect(openRow()).toBe("intent-c")
    await press("k")
    expect(openRow()).toBe("intent-b")
  })

  test("a starts the passkey signing for the shown intent and nothing else signs", async () => {
    await render()
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "cancelled", message: "x" },
    })
    await press("a")
    expect(signApproval).toHaveBeenCalledTimes(1)
    expect(signApproval.mock.calls[0]?.[0]).toMatchObject({
      intentId: "intent-a",
      payloadHash: HASH,
    })
    expect(document.body.textContent).toContain("Cancelled. Nothing was sent.")
  })

  test("a does not sign while the payload has not loaded", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.endsWith("/approvals")
            ? Response.json({ intents })
            : new Response(null, { status: 500 })
        )
      )
    )
    mount()
    await settle()
    await press("a")
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("r asks why, and no reason still turns it down", async () => {
    await render()
    await press("r")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Why? You can skip this."
    )
    await click("No reason")
    expect(calls).toContain("POST /api/gate/approvals/intent-a/decision")
    expect(
      document.querySelector('[data-decided] [role="status"]')?.textContent
    ).toBe("Turned down. Nothing was sent.")
  })

  test("while it asks why, a signs nothing and j does not move", async () => {
    await render()
    await press("r")
    await press("a")
    await press("j")
    expect(signApproval).not.toHaveBeenCalled()
    expect(openRow()).toBe("intent-a")
  })

  test("s passes over the shown intent, and round to the first after the last", async () => {
    await render()
    await press("s")
    expect(openRow()).toBe("intent-b")
    expect(document.activeElement?.id).toBe("card-intent-b")
    await press("s")
    await press("s")
    expect(openRow()).toBe("intent-a")
    expect(calls).not.toContain("POST /api/gate/approvals/intent-a/decision")
  })

  test("Enter moves focus to the card", async () => {
    await render()
    await press("Enter")
    expect(document.activeElement?.id).toBe("card-intent-a")
  })

  test("Enter on a focused button leaves the button to act", async () => {
    await render()
    const row = document.querySelector<HTMLElement>(
      '[data-queue-row="intent-b"]'
    )
    row?.focus()
    await press("Enter", row as HTMLElement)
    expect(document.activeElement?.id).not.toBe("card-intent-b")
  })

  test("Escape returns focus to the selected row in the list", async () => {
    await render()
    await press("j")
    await press("Enter")
    expect(document.activeElement?.id).toBe("card-intent-b")
    await press("Escape", document.activeElement as HTMLElement)
    expect(document.activeElement?.getAttribute("data-queue-row")).toBe(
      "intent-b"
    )
  })

  test.each(["a", "r", "s", "j", "k", "Enter"])(
    "%s typed in an input does nothing",
    async (key) => {
      await render()
      const field = document.createElement("input")
      document.body.append(field)
      await press("j")
      const before = openRow()
      await press(key, field)
      expect(signApproval).not.toHaveBeenCalled()
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(openRow()).toBe(before)
      expect(document.activeElement?.id).not.toBe("card-intent-b")
    }
  )

  test("a held modifier, as in the browser's own shortcuts, is ignored", async () => {
    await render()
    await press("a", document.body, { metaKey: true })
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("the action buttons name their keys", async () => {
    await render()
    const keyOf = (label: string) =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.startsWith(label))
        ?.getAttribute("aria-keyshortcuts")
    expect(keyOf("Send")).toBe("a")
    expect(keyOf("Edit")).toBe("e")
    expect(keyOf("Turn down")).toBe("r")
    expect(keyOf("Skip")).toBe("s")
  })

  test("with every row closed the action keys do nothing and j opens the first", async () => {
    await render()
    await click("Reply to")
    expect(openRow()).toBeUndefined()
    await press("a")
    await press("r")
    expect(signApproval).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await press("j")
    expect(openRow()).toBe("intent-a")
  })
})

describe("Which card a key is for", () => {
  /** Another card that takes keys, before or after this one in the chat. */
  function otherCard(where: "before" | "after") {
    const card = document.createElement("div")
    card.setAttribute("data-card-keys", "j k")
    const field = document.createElement("button")
    card.append(field)
    if (where === "before") document.body.prepend(card)
    else document.body.append(card)
    return field
  }

  test("the root names the keys it takes", async () => {
    await render()
    expect(
      document.querySelector("[data-card-keys]")?.getAttribute("data-card-keys")
    ).toBe("j k a c e r s Enter Escape")
  })

  test("a newer card has the keys until the focus is in this one", async () => {
    await render()
    otherCard("after")
    await press("j")
    expect(openRow()).toBe("intent-a")
    act(() =>
      document
        .querySelector<HTMLElement>('[data-queue-row="intent-a"]')
        ?.focus()
    )
    await press("j")
    expect(openRow()).toBe("intent-b")
  })

  test("an older card has them only while it holds the focus", async () => {
    await render()
    const field = otherCard("before")
    await press("j")
    expect(openRow()).toBe("intent-b")
    act(() => field.focus())
    await press("j")
    expect(openRow()).toBe("intent-b")
  })

  test("inside a full-size layer the keys still work; under another one they do not", async () => {
    stubGate(intents)
    const layer = document.createElement("div")
    layer.setAttribute("role", "dialog")
    document.body.append(layer)
    const root = createRoot(layer)
    roots.push(root)
    act(() => root.render(<QueueView size="full" />))
    await settle()
    await press("j")
    expect(openRow()).toBe("intent-b")
    const above = document.createElement("div")
    above.setAttribute("role", "dialog")
    document.body.append(above)
    await press("j")
    expect(openRow()).toBe("intent-b")
  })
})

describe("Working through the queue", () => {
  test("Skip shows the next intent and leaves this one waiting", async () => {
    await render()
    await click("Skip")
    expect(openRow()).toBe("intent-b")
    expect(document.activeElement?.id).toBe("card-intent-b")
    expect(document.querySelectorAll("[data-queue-row]")).toHaveLength(3)
  })

  test("a decision goes on to the next intent, not back to the one skipped", async () => {
    await render()
    await click("Skip")
    await click("Turn down")
    await click("No reason")
    expect(openRow()).toBe("intent-c")
    expect(document.activeElement?.id).toBe("card-intent-c")
    // Nothing follows the last one, so the one passed over comes back.
    await click("Turn down")
    await click("No reason")
    expect(openRow()).toBe("intent-a")
    expect(document.querySelector('button[aria-keyshortcuts="s"]')).toBeNull()
  })

  test("with one intent waiting, s does nothing", async () => {
    await render([intents[0]])
    await press("s")
    expect(openRow()).toBe("intent-a")
    expect(document.activeElement?.id).not.toBe("card-intent-a")
  })
})
