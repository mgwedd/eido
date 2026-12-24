// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { SidebarProvider } from "@eido/ui/components/sidebar"
import { AppSidebar } from "../components/app-sidebar"
import { PhoneTabBar } from "../components/phone-tab-bar"
import ShellLayout from "../app/(shell)/layout"
import {
  QueueCountProvider,
  useRefreshQueueCount,
} from "../components/queue-count"
import { queued } from "./fixtures/queue"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const navigation = vi.hoisted(() => ({ pathname: "/" }))
vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => ({ push: () => undefined }),
}))
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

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

function tree() {
  return (
    <SidebarProvider>
      <QueueCountProvider>
        <AppSidebar />
        <PhoneTabBar />
      </QueueCountProvider>
    </SidebarProvider>
  )
}

let root: Root
let container: HTMLElement

async function mount() {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(tree())
    await flush()
  })
}

function queueLinks(): HTMLAnchorElement[] {
  return [...container.querySelectorAll<HTMLAnchorElement>("a")].filter(
    (a) => a.getAttribute("href") === "/queue"
  )
}

beforeEach(() => {
  navigation.pathname = "/"
})

afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ""
})

describe("Queue nav badge", () => {
  test("shows the pending count on both navs with the count in the link name", async () => {
    stubGate(Response.json({ intents: intents(3) }))
    await mount()
    const [sidebar, phone] = queueLinks()
    expect(sidebar?.getAttribute("aria-label")).toBe("Queue, 3 pending")
    expect(phone?.getAttribute("aria-label")).toBe("Queue, 3 pending")
    // The sidebar also carries the "g q" shortcut hint after the pill.
    expect(sidebar?.textContent).toMatch(/^Queue3/)
    expect(phone?.textContent).toBe("Queue· 3")
  })

  test("hides the badge when nothing is pending", async () => {
    stubGate(Response.json({ intents: [] }))
    await mount()
    const [sidebar, phone] = queueLinks()
    expect(sidebar?.hasAttribute("aria-label")).toBe(false)
    expect(phone?.hasAttribute("aria-label")).toBe(false)
    expect(sidebar?.textContent).not.toMatch(/\d/)
    expect(phone?.textContent).toBe("Queue")
  })

  test("hides the badge, not a zero, when the gate is unreachable", async () => {
    stubGate(new TypeError("network"))
    await mount()
    const [sidebar, phone] = queueLinks()
    expect(sidebar?.hasAttribute("aria-label")).toBe(false)
    expect(phone?.hasAttribute("aria-label")).toBe(false)
    expect(sidebar?.textContent).not.toMatch(/\d/)
    expect(phone?.textContent).toBe("Queue")
  })

  test("shows a skeleton only while loading", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {}))
    )
    await mount()
    for (const link of queueLinks()) {
      expect(link.querySelector('[data-slot="skeleton"]')).not.toBe(null)
      expect(link.hasAttribute("aria-label")).toBe(false)
    }
  })

  test("recounts when the owner comes back after a while", async () => {
    const gate = stubGate(
      Response.json({ intents: intents(1) }),
      Response.json({ intents: intents(2) })
    )
    await mount()
    expect(queueLinks()[0]?.getAttribute("aria-label")).toBe("Queue, 1 pending")
    await act(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
      window.dispatchEvent(new Event("focus"))
      await flush()
    })
    expect(gate).toHaveBeenCalledTimes(2)
    expect(queueLinks()[0]?.getAttribute("aria-label")).toBe("Queue, 2 pending")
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

  test("recounts on navigation", async () => {
    const gate = stubGate(
      Response.json({ intents: intents(1) }),
      Response.json({ intents: [] })
    )
    await mount()
    navigation.pathname = "/queue"
    await act(async () => {
      root.render(tree())
      await flush()
    })
    expect(gate).toHaveBeenCalledTimes(2)
    expect(queueLinks()[0]?.hasAttribute("aria-label")).toBe(false)
  })
})

/** A page that decides something, as the Queue does. */
function Decide() {
  const recount = useRefreshQueueCount()
  return <button onClick={recount}>Decide</button>
}

test("a page in the shell recounts what the navigation shows", async () => {
  let waiting = 3
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input) =>
      Promise.resolve(
        input === "/api/gate/approvals"
          ? Response.json({ intents: intents(waiting) })
          : new Response(null, { status: 404 })
      )
    )
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(
      <ShellLayout>
        <Decide />
      </ShellLayout>
    )
    await flush()
  })
  expect(queueLinks()[0]?.getAttribute("aria-label")).toBe("Queue, 3 pending")
  waiting = 2
  const decide = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Decide"
  )
  await act(async () => {
    decide?.click()
    await flush()
  })
  expect(queueLinks()[0]?.getAttribute("aria-label")).toBe("Queue, 2 pending")
})
