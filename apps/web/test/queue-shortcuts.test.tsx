// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { QueueView } from "../components/queue-view"
import { ThingCard } from "../components/thing-card"
import { SECOND_PRESS_MS } from "../hooks/use-second-press"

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
            party: "eido",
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

/** Until what came up by itself has stood there for a moment. */
const pause = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, SECOND_PRESS_MS)))

/** As a click on the card leaves it: the keys that decide need the focus in it. */
const takeInHand = () =>
  act(() => document.querySelector<HTMLElement>("article")?.focus())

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
    takeInHand()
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
    expect(document.body.textContent).toContain("Cancelled. Nothing was done.")
  })

  test("typed ahead while the card came up by itself, no key decides or opens anything", async () => {
    await render()
    for (const key of ["a", "c", "r", "e", "s", "Enter", "Escape"])
      await press(key)
    expect(signApproval).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(openRow()).toBe("intent-a")
    // Moving through it does not take the keyboard either, so the next key decides nothing.
    await press("j")
    expect(openRow()).toBe("intent-b")
    expect(document.activeElement).toBe(document.body)
    await press("a")
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("an answer that comes while the owner types elsewhere leaves the keyboard there", async () => {
    await render()
    let answer: (value: unknown) => void = () => undefined
    signApproval.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    takeInHand()
    await press("a")
    const box = document.createElement("textarea")
    document.body.append(box)
    act(() => box.focus())
    answer({ ok: true, value: { intentId: "intent-a", state: "approved" } })
    await settle()
    expect(openRow()).toBe("intent-b")
    expect(document.activeElement).toBe(box)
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
    takeInHand()
    await press("a")
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("r asks why, and no reason still turns it down", async () => {
    await render()
    takeInHand()
    await press("r")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Why?"
    )
    await click("No reason")
    expect(calls).toContain("POST /api/gate/approvals/intent-a/decision")
    expect(
      document.querySelector('[data-decided] [role="status"]')?.textContent
    ).toBe("Turned down. Nothing was sent.")
  })

  test("while it asks why, a signs nothing and j does not move", async () => {
    await render()
    takeInHand()
    await press("r")
    await press("a")
    await press("j")
    expect(signApproval).not.toHaveBeenCalled()
    expect(openRow()).toBe("intent-a")
  })

  test("s passes over the shown intent, and round to the first after the last", async () => {
    await render()
    takeInHand()
    await press("s")
    expect(openRow()).toBe("intent-b")
    expect(document.activeElement?.id).toBe("card-intent-b")
    expect(document.querySelectorAll("[data-queue-row]")).toHaveLength(3)
    await pause()
    await press("s")
    // The second half of a double press passes over nothing.
    await press("s")
    expect(openRow()).toBe("intent-c")
    await pause()
    await press("s")
    expect(openRow()).toBe("intent-a")
    expect(calls).not.toContain("POST /api/gate/approvals/intent-a/decision")
  })

  test("Enter moves focus from the frame of the card, which has it once opened, to what waits", async () => {
    await render()
    const frame = document.querySelector("div")
    frame?.setAttribute("data-thing", "waiting")
    frame?.setAttribute("tabindex", "-1")
    act(() => frame?.focus())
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
    takeInHand()
    await press("j")
    // The card in hand went away, and the hand went on to the next.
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
    takeInHand()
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
    // Another row opens with a tap, so passing one over is only a key.
    expect(keyOf("Skip")).toBeUndefined()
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

describe("Where a key counts", () => {
  test("the root names the keys it takes", async () => {
    await render()
    expect(
      document.querySelector("[data-card-keys]")?.getAttribute("data-card-keys")
    ).toBe("j k a c e r s Enter Escape")
  })

  test("inside a full-size layer the keys still work, and Escape is the layer's; under another one they do not", async () => {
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
    await press("Escape")
    expect(document.activeElement).toBe(document.body)
    const above = document.createElement("div")
    above.setAttribute("role", "dialog")
    document.body.append(above)
    await press("j")
    expect(openRow()).toBe("intent-b")
  })
})

describe("Working through the queue", () => {
  test("a decision goes on to the next intent, not back to the one skipped", async () => {
    await render()
    takeInHand()
    await press("s")
    await pause()
    await click("Turn down")
    await click("No reason")
    expect(openRow()).toBe("intent-c")
    expect(document.activeElement?.id).toBe("card-intent-c")
    await pause()
    // Nothing follows the last one, so the one passed over comes back.
    await click("Turn down")
    await click("No reason")
    expect(openRow()).toBe("intent-a")
    await press("s")
    expect(openRow()).toBe("intent-a")
  })

  test("a second press decides nothing about the one that came up, until it has stood there", async () => {
    await render()
    takeInHand()
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved" },
    })
    const off = (key: string) =>
      document.querySelector<HTMLButtonElement>(
        `article button[aria-keyshortcuts="${key}"]`
      )?.disabled
    await press("a")
    expect(openRow()).toBe("intent-b")
    for (const key of ["a", "r", "e", "s"]) await press(key)
    expect(signApproval).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(openRow()).toBe("intent-b")
    // Nor does a finger: the buttons of the next one stand about where those were.
    expect([off("a"), off("r"), off("e")]).toEqual([true, true, true])
    await pause()
    expect([off("a"), off("r"), off("e")]).toEqual([false, false, false])
    await press("a", document.body, { repeat: true })
    expect(signApproval).toHaveBeenCalledTimes(1)
    await press("a")
    expect(signApproval).toHaveBeenCalledTimes(2)
  })

  test("one the owner went to can be decided at once", async () => {
    await render()
    takeInHand()
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "cancelled", message: "x" },
    })
    await press("s")
    await press("j")
    expect(openRow()).toBe("intent-c")
    await press("a")
    expect(signApproval).toHaveBeenCalledTimes(1)
  })

  test("with one intent waiting, s does nothing", async () => {
    await render([intents[0]])
    await press("s")
    expect(openRow()).toBe("intent-a")
    expect(document.activeElement?.id).not.toBe("card-intent-a")
  })

  test.each([
    ["r", "Turn down", false],
    ["e", "Edit before approving", false],
    ["e", "Edit before approving", true],
  ])(
    "%s, then Escape, leaves the keys of a card that was just opened working (%s, full size: %s)",
    async (key, title, full) => {
      stubGate(intents)
      const container = document.createElement("div")
      document.body.append(container)
      const root = createRoot(container)
      roots.push(root)
      const nothing = () => undefined
      act(() =>
        root.render(
          <ThingCard
            card={{
              id: "card-1",
              type: "card",
              thread: "main",
              kind: "waiting",
              params: {},
              folded: false,
            }}
            full={full}
            active
            asked={{}}
            mayFocus={() => true}
            onFull={nothing}
            onClose={nothing}
            onTouch={nothing}
            onUnsaved={nothing}
          />
        )
      )
      await vi.waitFor(async () => {
        await settle()
        expect(openRow()).toBe("intent-a")
      }, 10_000)
      const sheet = () =>
        document.querySelector('[data-slot="sheet-content"] h2')?.textContent
      const frame = document.activeElement
      expect(frame?.matches("[data-thing], [data-full-size]")).toBe(true)
      for (let time = 0; time < 2; time++) {
        await press(key, document.activeElement as HTMLElement)
        expect(sheet()).toBe(title)
        await press("Escape", document.activeElement as HTMLElement)
        expect(sheet()).toBeUndefined()
        expect(document.activeElement).toBe(frame)
      }
    },
    20_000
  )
})
