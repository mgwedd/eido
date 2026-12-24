// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ReachabilityProvider } from "../components/reachability"
import {
  REFRESH_MESSAGE,
  keepShown,
  useRefreshOnReturn,
} from "../hooks/use-refresh-on-return"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
let worker: EventTarget
const refresh = vi.fn()
const probe = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.useFakeTimers()
  refresh.mockReset()
  probe.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal("fetch", probe)
  worker = new EventTarget()
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: worker,
  })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  Reflect.deleteProperty(navigator, "serviceWorker")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function Page({ paused }: { paused?: boolean }) {
  useRefreshOnReturn(refresh, { paused })
  return null
}

const mount = (paused?: boolean) =>
  act(async () => {
    root.render(
      <ReachabilityProvider>
        <Page paused={paused} />
      </ReachabilityProvider>
    )
    await vi.advanceTimersByTimeAsync(0)
  })

const later = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

const fire = (target: EventTarget, event: Event) =>
  act(async () => {
    target.dispatchEvent(event)
    await vi.advanceTimersByTimeAsync(0)
  })

const focus = () => fire(window, new Event("focus"))
const visibility = (state: DocumentVisibilityState) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state)
  return fire(document, new Event("visibilitychange"))
}
const tap = (data: unknown = REFRESH_MESSAGE) =>
  fire(worker, new MessageEvent("message", { data }))

describe("useRefreshOnReturn", () => {
  test("refreshes once for a return, however many events it fires", async () => {
    await mount()
    await later(31_000)
    await visibility("visible")
    await focus()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  test("a page being hidden is not a return", async () => {
    await mount()
    await later(31_000)
    await visibility("hidden")
    expect(refresh).not.toHaveBeenCalled()
  })

  test("a quick look away reads nothing, the first load included", async () => {
    await mount()
    await later(29_000)
    await focus()
    expect(refresh).not.toHaveBeenCalled()
    await later(1_000)
    await focus()
    await later(29_000)
    await focus()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  test("a tapped notification refreshes at once, and its focus adds nothing", async () => {
    await mount()
    await later(5_000)
    await tap()
    await focus()
    expect(refresh).toHaveBeenCalledTimes(1)
    await later(5_000)
    await tap("something else")
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  test("the Mac coming back in reach refreshes, without waiting out the quiet time", async () => {
    await mount()
    probe.mockRejectedValue(new TypeError("network"))
    await later(2_000)
    await fire(window, new Event("offline"))
    expect(refresh).not.toHaveBeenCalled()
    probe.mockResolvedValue(new Response(null, { status: 204 }))
    await fire(window, new Event("online"))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  test("a pause drops a plain return and keeps a tap for when it ends", async () => {
    await mount(true)
    await later(31_000)
    await focus()
    await mount(false)
    expect(refresh).not.toHaveBeenCalled()

    await mount(true)
    await tap()
    expect(refresh).not.toHaveBeenCalled()
    await mount(false)
    expect(refresh).toHaveBeenCalledTimes(1)
    await mount(true)
    await mount(false)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  test("stops listening when the page goes", async () => {
    await mount()
    await act(async () => {
      root.render(null)
      await vi.advanceTimersByTimeAsync(0)
    })
    await later(31_000)
    await focus()
    await tap()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe("keepShown", () => {
  type State = { status: "loading" | "error" | "offline" | "empty" | "ready" }
  const after = (current: State["status"], next: State["status"]) =>
    keepShown<State>({ status: next })({ status: current }).status

  test("a failed read leaves what is shown, and a good one replaces it", () => {
    expect(after("ready", "error")).toBe("ready")
    expect(after("ready", "offline")).toBe("ready")
    expect(after("empty", "error")).toBe("empty")
    expect(after("ready", "empty")).toBe("empty")
  })

  test("with nothing shown yet a failure says so", () => {
    expect(after("loading", "error")).toBe("error")
    expect(after("error", "offline")).toBe("offline")
  })
})

test.each([
  ["left empty by the browser", { value: undefined }],
  [
    "that throws when it is read",
    {
      get: () => {
        throw new DOMException("blocked", "SecurityError")
      },
    },
  ],
])(
  "coming back still refreshes with a service worker %s",
  async (_, worker) => {
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      ...worker,
    })
    await mount()
    await later(31_000)
    await fire(window, new Event("focus"))
    expect(refresh).toHaveBeenCalledOnce()
  }
)
