// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ConfirmButton } from "../components/confirm/confirm-button"
import { QueueView } from "../components/queue-view"
import { hashOf, press, ready, tick } from "./batch-gate-stub"
import { entry } from "./fixtures/activity"
import { batchPrepared, batchQueue } from "./fixtures/queue-batch"
import { IPHONE_UA } from "./platform"
import { json, stubOwnerGate } from "./owner-gate"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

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

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const button = () => {
  const found = container.querySelector("button")
  if (found === null) throw new Error("no button")
  return found
}
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

describe("the confirm button", () => {
  test("names and shows the passkey exactly when it asks for one", () => {
    act(() => root.render(<ConfirmButton strength="passkey" action="Open" />))
    expect(button().textContent).toBe("Open with passkey")
    expect(button().querySelector("svg")).not.toBeNull()
    act(() => root.render(<ConfirmButton strength="tap" action="Close now" />))
    expect(button().textContent).toBe("Close now")
    expect(button().querySelector("svg")).toBeNull()
  })

  test("a long name wraps in the button and never runs out of a small phone", () => {
    act(() =>
      root.render(
        <ConfirmButton
          strength="passkey"
          action="Send what I approved"
          className="min-h-11"
        />
      )
    )
    const classes = [...button().classList]
    expect(classes).toEqual(
      expect.arrayContaining([
        "h-auto",
        "min-h-11",
        "max-w-full",
        "whitespace-normal",
      ])
    )
    expect(classes).not.toContain("whitespace-nowrap")
  })

  test("calls the passkey what this device does", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE_UA)
    act(() =>
      root.render(<ConfirmButton strength="passkey" action="Approve" />)
    )
    expect(button().textContent).toBe("Approve with Face ID")
  })

  test("while it runs, a second press does nothing", async () => {
    let finish = () => undefined as void
    const onConfirm = vi.fn(
      () => new Promise<void>((resolve) => (finish = () => resolve()))
    )
    act(() =>
      root.render(
        <ConfirmButton strength="tap" action="Approve" onConfirm={onConfirm} />
      )
    )
    act(() => {
      button().click()
      button().click()
    })
    expect(onConfirm).toHaveBeenCalledOnce()
    finish()
    await settle()
    act(() => button().click())
    expect(onConfirm).toHaveBeenCalledTimes(2)
  })

  test("while it waits it says for what, and cannot be pressed", () => {
    act(() =>
      root.render(<ConfirmButton strength="passkey" action="Open" busy />)
    )
    expect(button().textContent).toBe("Waiting for your passkey…")
    expect(button().disabled).toBe(true)
    // A tap waits for nobody, so it keeps its own words.
    act(() => root.render(<ConfirmButton strength="tap" action="Save" busy />))
    expect(button().textContent).toBe("Save")
    expect(button().getAttribute("aria-busy")).toBe("true")
  })
})

describe("a waiting step that eido can undo", () => {
  const TODO = "11111111-2222-4333-8444-555555555555"
  test(
    "says what the tap does, asks for no passkey, and then offers Undo",
    async () => {
      const get = vi.fn()
      vi.stubGlobal("navigator", {
        userAgent: "",
        maxTouchPoints: 0,
        credentials: { get },
      })
      const [todo] = batchQueue
      if (todo === undefined) throw new Error("no to-do")
      let waiting = [{ ...todo, id: TODO }]
      const calls = stubOwnerGate({
        "/passkey/status": json(200, {
          enrolled: true,
          sessionExpiresAt: null,
        }),
        "/approvals": () => json(200, { intents: waiting }),
        [`/approvals/${TODO}/nonce`]: json(200, {
          ...batchPrepared("todo-1", hashOf("todo-1")),
          intentId: TODO,
        }),
        [`/intents/${TODO}/tap`]: () => {
          waiting = []
          return json(200, {
            intentId: TODO,
            state: "approved",
            nudge: false,
            execution: "executed",
          })
        },
        "/audit?limit=50&view=actions": json(200, {
          entries: [entry(130, { target: TODO, undo: "available" })],
        }),
      })
      act(() => root.render(<QueueView />))
      await waitUntil(
        () => ready(container, "Add to-do"),
        "never ready to approve"
      )
      expect(container.textContent).toContain(
        "Takes effect at once. You can undo it after."
      )
      act(() => press(container, "Add to-do"))
      await waitUntil(() => ready(container, "Undo"), "Undo never came")
      expect(calls.filter((call) => call.path.endsWith("/tap"))).toEqual([
        {
          method: "POST",
          path: `/intents/${TODO}/tap`,
          body: { payloadHash: hashOf("todo-1") },
        },
      ])
      expect(get).not.toHaveBeenCalled()
      expect(container.textContent).toMatch(/Added, \d/)
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

test(
  "a tap the gate will not take says that it needs the passkey",
  async () => {
    const [todo] = batchQueue
    if (todo === undefined) throw new Error("no to-do")
    stubOwnerGate({
      "/passkey/status": json(200, { enrolled: true, sessionExpiresAt: null }),
      "/approvals": json(200, { intents: [todo] }),
      "/approvals/todo-1/nonce": json(
        200,
        batchPrepared("todo-1", hashOf("todo-1"))
      ),
      "/intents/todo-1/tap": json(403, {
        code: "verification_failed",
        message: "this one is approved with your passkey",
      }),
    })
    act(() => root.render(<QueueView />))
    await waitUntil(() => ready(container, "Add to-do"), "never ready")
    act(() => press(container, "Add to-do"))
    await waitUntil(
      () =>
        container.textContent?.includes(
          "This one needs your passkey. Nothing was done"
        ) === true,
      "never said why"
    )
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a tap on something that changed meanwhile shows it as it is now, and approving that is another press",
  async () => {
    const [todo] = batchQueue
    if (todo === undefined) throw new Error("no to-do")
    const was = batchPrepared("todo-1", hashOf("todo-1"))
    const payload = '{"args":{"title":"Buy paint"},"kind":"things.add_todo"}'
    const now = {
      ...was,
      payload,
      payloadHash: createHash("sha256").update(payload).digest("hex"),
    }
    let held = was
    const calls = stubOwnerGate({
      "/passkey/status": json(200, { enrolled: true, sessionExpiresAt: null }),
      "/approvals": json(200, { intents: [todo] }),
      "/approvals/todo-1/nonce": () => json(200, held),
      "/intents/todo-1/tap": ({ body }) =>
        JSON.stringify(body) ===
        JSON.stringify({ payloadHash: held.payloadHash })
          ? json(200, { intentId: "todo-1", state: "approved", nudge: false })
          : json(409, {
              code: "batch_refused",
              reason: "changed",
              intentId: "todo-1",
              message: "an item no longer matches its payload hash",
            }),
    })
    const taps = () => calls.filter(({ path }) => path.endsWith("/tap"))
    act(() => root.render(<QueueView />))
    await waitUntil(() => ready(container, "Add to-do"), "never ready")
    held = now
    act(() => press(container, "Add to-do"))
    await waitUntil(
      () =>
        container.textContent?.includes("Changed. This is how it is now.") ===
        true,
      "never said that it changed"
    )
    expect(container.querySelector("article")?.textContent).toContain(
      "Buy paint"
    )
    // A second press that was meant for what stood there before does nothing.
    expect(ready(container, "Add to-do")).toBe(false)
    await waitUntil(() => ready(container, "Add to-do"), "never ready again")
    expect(taps()).toHaveLength(1)
    act(() => press(container, "Add to-do"))
    await waitUntil(() => taps().length === 2, "never approved")
    expect(taps()[1]?.body).toEqual({ payloadHash: now.payloadHash })
  },
  WAITING_TEST_TIMEOUT_MS
)

describe("several waiting steps that eido can undo", () => {
  const IDS = ["todo-1", "todo-2"]
  test(
    "are approved together by one tap, each with the hash that was on screen",
    async () => {
      const [todo] = batchQueue
      if (todo === undefined) throw new Error("no to-do")
      const prepared = (intentId: string) =>
        json(200, { ...batchPrepared("todo-1", hashOf("todo-1")), intentId })
      const calls = stubOwnerGate({
        "/passkey/status": json(200, {
          enrolled: true,
          sessionExpiresAt: null,
        }),
        "/approvals": json(200, {
          intents: IDS.map((id) => ({ ...todo, id })),
        }),
        "/approvals/todo-1/nonce": prepared("todo-1"),
        "/approvals/todo-2/nonce": prepared("todo-2"),
        "/intents/tap": json(200, {
          state: "approved",
          nudge: false,
          items: IDS.map((intentId) => ({ intentId, execution: "executed" })),
        }),
      })
      act(() => root.render(<QueueView />))
      await waitUntil(
        () => ready(container, "Approve several"),
        "never offered several"
      )
      act(() => press(container, "Approve several"))
      act(() => tick(container, "todo-1"))
      act(() => tick(container, "todo-2"))
      act(() => press(container, "Review 2"))
      await waitUntil(() => ready(container, "Approve 2"), "never reviewed")
      act(() => press(container, "Approve 2"))
      await waitUntil(
        () => container.querySelectorAll("[data-execution]").length === 2,
        "no results"
      )
      expect(calls.filter((call) => call.method === "POST").at(-1)).toEqual({
        method: "POST",
        path: "/intents/tap",
        body: {
          items: IDS.map((intentId) => ({
            intentId,
            payloadHash: hashOf("todo-1"),
          })),
        },
      })
    },
    WAITING_TEST_TIMEOUT_MS
  )
})
