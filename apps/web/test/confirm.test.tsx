// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ConfirmButton } from "../components/confirm/confirm-button"
import { QueueView } from "../components/queue-view"
import { hashOf, press, ready } from "./batch-gate-stub"
import { entry, EXECUTED_ID } from "./fixtures/activity"
import { batchPrepared, batchQueue } from "./fixtures/queue-batch"
import { IPHONE_UA } from "./platform"
import { json, stubOwnerGate, type GateCall } from "./owner-gate"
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
        "/audit?limit=50": json(200, {
          entries: [entry(130, { target: TODO, undo: "available" })],
        }),
      })
      act(() => root.render(<QueueView />))
      await waitUntil(
        () => ready(container, "Approve"),
        "never ready to approve"
      )
      expect(container.textContent).toContain(
        "Takes effect at once. You can undo it after."
      )
      act(() => press(container, "Approve"))
      await waitUntil(() => ready(container, "Undo"), "Undo never came")
      expect(calls.filter((call) => call.path.endsWith("/tap"))).toEqual([
        { method: "POST", path: `/intents/${TODO}/tap`, body: {} },
      ])
      expect(get).not.toHaveBeenCalled()
      expect(container.textContent).toContain("Approved and done")
    },
    WAITING_TEST_TIMEOUT_MS
  )
})
