// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  QueueCountProvider,
  useQueueCount,
  useRefreshQueueCount,
} from "../components/queue-count"
import { useWorkChanged, WORK_CHANGED_MS } from "../hooks/use-work-changed"
import { queued } from "./fixtures/queue"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

function intents(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...queued[0],
    id: `intent-${i}`,
  }))
}

function stubGate(...replies: (Response | Error)[]) {
  const fetchMock = vi.fn(() => {
    const reply = replies.length > 1 ? replies.shift() : replies[0]
    return reply instanceof Error
      ? Promise.reject(reply)
      : Promise.resolve(reply?.clone())
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** What the chat reads: the count, and the function a decision calls. */
function Probe() {
  const queue = useQueueCount()
  const recount = useRefreshQueueCount()
  return (
    <>
      <output>{JSON.stringify(queue)}</output>
      <button onClick={recount}>Decide</button>
    </>
  )
}

let root: Root
let container: HTMLElement

async function mount(card?: ReactNode) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(
      <QueueCountProvider>
        <Probe />
        {card}
      </QueueCountProvider>
    )
    await flush()
  })
}

const shown = (): unknown =>
  JSON.parse(container.querySelector("output")?.textContent ?? "null")

afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ""
})

describe("the count of what waits", () => {
  test("is the length of the gate's list", async () => {
    stubGate(Response.json({ intents: intents(3) }))
    await mount()
    expect(shown()).toEqual({ status: "ready", count: 3 })
  })

  test("is unknown, not zero, when the gate is unreachable", async () => {
    stubGate(new TypeError("network"))
    await mount()
    expect(shown()).toEqual({ status: "unreachable" })
  })

  test("is loading until the gate answers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {}))
    )
    await mount()
    expect(shown()).toEqual({ status: "loading" })
  })

  test("recounts when the owner comes back after a while", async () => {
    const gate = stubGate(
      Response.json({ intents: intents(1) }),
      Response.json({ intents: intents(2) })
    )
    await mount()
    expect(shown()).toEqual({ status: "ready", count: 1 })
    await act(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
      window.dispatchEvent(new Event("focus"))
      await flush()
    })
    expect(gate).toHaveBeenCalledTimes(2)
    expect(shown()).toEqual({ status: "ready", count: 2 })
  })

  describe("the app icon and the alerts on the lock screen", () => {
    const setAppBadge = vi.fn<(count: number) => Promise<void>>()
    const close = vi.fn()
    const getNotifications = vi.fn<(filter: object) => Promise<object[]>>()

    beforeEach(() => {
      vi.resetAllMocks()
      setAppBadge.mockResolvedValue()
      getNotifications.mockResolvedValue([{ close }, { close }])
      vi.stubGlobal("navigator", {
        ...navigator,
        setAppBadge,
        serviceWorker: {
          getRegistration: () => Promise.resolve({ getNotifications }),
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      })
    })

    test("the icon carries the count while approvals wait, and their alerts stay", async () => {
      stubGate(Response.json({ intents: intents(3) }))
      await mount()
      expect(setAppBadge.mock.calls).toEqual([[3]])
      expect(getNotifications).not.toHaveBeenCalled()
    })

    test("an empty queue clears the icon and closes only the queue's alerts", async () => {
      // A refused badge does not keep the old alerts open.
      setAppBadge.mockRejectedValue(new Error("not allowed"))
      stubGate(Response.json({ intents: [] }))
      await mount()
      expect(setAppBadge.mock.calls).toEqual([[0]])
      expect(getNotifications.mock.calls).toEqual([[{ tag: "eido-queue" }]])
      expect(close).toHaveBeenCalledTimes(2)
    })

    test("an unreachable gate leaves both as they were", async () => {
      stubGate(new TypeError("network"))
      await mount()
      expect(setAppBadge).not.toHaveBeenCalled()
      expect(getNotifications).not.toHaveBeenCalled()
    })
  })

  test("tells the cards when others wait than before, also when they are as many", async () => {
    stubGate(
      Response.json({ intents: intents(2) }),
      Response.json({ intents: intents(2) }),
      Response.json({ intents: intents(3).slice(1) })
    )
    const told = vi.fn()
    function Card() {
      useWorkChanged(told)
      return null
    }
    await mount(<Card />)
    const recount = () =>
      act(async () => {
        container.querySelector("button")?.click()
        await new Promise((resolve) => setTimeout(resolve, 2 * WORK_CHANGED_MS))
      })
    await recount()
    expect(told).not.toHaveBeenCalled()
    await recount()
    expect(told).toHaveBeenCalledTimes(1)
  })

  test("recounts at once after a decision", async () => {
    const gate = stubGate(
      Response.json({ intents: intents(1) }),
      Response.json({ intents: [] })
    )
    await mount()
    await act(async () => {
      container.querySelector("button")?.click()
      await flush()
    })
    expect(gate).toHaveBeenCalledTimes(2)
    expect(shown()).toEqual({ status: "ready", count: 0 })
  })
})
