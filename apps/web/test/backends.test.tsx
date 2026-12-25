// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ConnectionBanner } from "../components/connection-banner"
import { ReachabilityProvider } from "../components/reachability"
import {
  useRefreshOnReturn,
  useRetryOnReturn,
} from "../hooks/use-refresh-on-return"
import { tracedFetch } from "../lib/traced-fetch"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const CORE = "Mail, calendar and files are not answering"
const GATE = "Approvals are not answering"
const CORE_PROBE = "/api/core/profile"

type Answer = () => Promise<Response>
const ok: Answer = () => Promise.resolve(new Response(null, { status: 204 }))
/** What Tailscale answers for a backend that is down: the status and no JSON. */
const proxyError: Answer = () =>
  Promise.resolve(new Response("", { status: 502 }))
const networkError: Answer = () => Promise.reject(new TypeError("network"))

let container: HTMLElement
let root: Root
/** Asleep, the Mac takes the request and never answers. */
let asleep: boolean
let web: Answer
let core: Answer
let gate: Answer
let asked: string[]
const refresh = vi.fn()
const retry = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  web = core = gate = ok
  asleep = false
  asked = []
  refresh.mockReset()
  retry.mockReset()
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const url = input instanceof Request ? input.url : input.toString()
      asked.push(url)
      if (asleep)
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason as Error)
          )
        )
      if (url.startsWith("/api/core/")) return core()
      return url.startsWith("/api/gate/") ? gate() : web()
    })
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function Page({ failed }: { failed: boolean }) {
  useRefreshOnReturn(refresh)
  useRetryOnReturn(failed, retry)
  return null
}

const mount = (failed = false) =>
  act(async () => {
    root.render(
      <ReachabilityProvider>
        <ConnectionBanner />
        <Page failed={failed} />
      </ReachabilityProvider>
    )
    await vi.advanceTimersByTimeAsync(0)
  })

const later = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

const request = (url: string) =>
  act(async () => {
    await tracedFetch(url).catch(() => undefined)
    await vi.advanceTimersByTimeAsync(0)
  })

const visibility = (state: DocumentVisibilityState) =>
  act(async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state)
    document.dispatchEvent(new Event("visibilitychange"))
    await vi.advanceTimersByTimeAsync(0)
  })

const banner = () => container.textContent ?? ""
const probes = () => asked.filter((url) => url === CORE_PROBE).length

test("asks neither core nor the gate while both answer", async () => {
  await mount()
  await request("/api/core/today/events")
  await later(10 * 60_000)
  expect(asked.filter((url) => url.startsWith("/api/"))).toEqual([
    "/api/core/today/events",
  ])
})

test("names the part that is down, asks every 15 s, and reads the page again when it answers", async () => {
  await mount(true)
  core = proxyError
  await later(2_000)
  await request("/api/core/today/events")
  expect(banner()).toContain(CORE)
  expect(probes()).toBe(1)

  await later(15_000)
  expect(probes()).toBe(2)
  expect(refresh).not.toHaveBeenCalled()

  core = ok
  await later(15_000)
  expect(banner()).toBe("")
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(retry).toHaveBeenCalledTimes(1)
  await later(60_000)
  expect(probes()).toBe(3)
})

test("a page whose read worked is not read again by useRetryOnReturn", async () => {
  await mount(false)
  core = proxyError
  await later(2_000)
  await request("/api/core/obligations")
  core = ok
  await later(15_000)
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(retry).not.toHaveBeenCalled()
})

test("asks nothing while hidden, and at once when shown", async () => {
  await mount()
  core = proxyError
  await request("/api/core/today/events")
  await visibility("hidden")
  const before = probes()
  await later(5 * 60_000)
  expect(probes()).toBe(before)
  core = ok
  await visibility("visible")
  expect(probes()).toBe(before + 1)
  expect(banner()).toBe("")
})

test("the owner's own retry that works takes the line away", async () => {
  await mount()
  gate = proxyError
  await request("/api/gate/approvals")
  expect(banner()).toContain(GATE)
  gate = ok
  await request("/api/gate/approvals")
  expect(banner()).toBe("")
})

test("says so when both are down, and names the one that stays down", async () => {
  await mount()
  core = gate = networkError
  await request("/api/core/profile")
  await request("/api/gate/approvals")
  expect(banner()).toContain("eido is not answering on the Mac")
  gate = ok
  await later(15_000)
  expect(banner()).toContain(CORE)
})

test("one failure that the next request does not repeat says nothing", async () => {
  await mount()
  core = vi.fn<Answer>(ok).mockImplementationOnce(proxyError)
  await request("/api/core/today/events")
  expect(banner()).toBe("")
})

test("core's own 503 is an answer: it is up, its model is not", async () => {
  await mount()
  core = () =>
    Promise.resolve(
      Response.json(
        { error: { code: "busy", message: "busy" } },
        { status: 503 }
      )
    )
  await request("/api/core/proposals")
  expect(banner()).toBe("")
  expect(probes()).toBe(0)
})

test("with no connection at all only that is said, and core is not asked", async () => {
  await mount()
  web = core = networkError
  await request("/api/core/today/events")
  expect(banner()).toBe("Can't reach eido. Check that Tailscale is connected.")
  expect(probes()).toBe(0)
})

const AWAY = "Can't reach eido"

test("a Mac that is asleep gets its banner, and loses it once it is awake", async () => {
  asleep = true
  await mount()
  await later(8_000)
  expect(banner()).toContain(AWAY)
  asleep = false
  await later(15_000)
  expect(banner()).toBe("")
})

test("a change that hangs says that the Mac is away, and is not given up", async () => {
  await mount()
  asleep = true
  const ended = vi.fn()
  tracedFetch("/api/gate/intents/i-1/tap", { method: "POST" }).then(
    ended,
    ended
  )
  await later(16_000)
  expect(banner()).toContain(AWAY)
  await later(60 * 60_000)
  expect(ended).not.toHaveBeenCalled()
})

test("a slow answer from a Mac that is there says nothing", async () => {
  await mount()
  core = () => new Promise(() => undefined)
  void tracedFetch("/api/core/proposals", { method: "POST" })
  await later(60_000)
  expect(banner()).toBe("")
  expect(probes()).toBe(0)
})

test("a read of a part that hangs names it, though the web server answers", async () => {
  await mount()
  core = () =>
    new Promise((_resolve, reject) => {
      // As a real one does when it is given up.
      setTimeout(() => reject(new TypeError("no answer in time")), 20_000)
    })
  void tracedFetch("/api/core/today/events").catch(() => undefined)
  await later(40_000)
  expect(banner()).toContain(CORE)
})
