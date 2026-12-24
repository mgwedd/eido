// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { SidebarProvider } from "@eido/ui/components/sidebar"
import type { PendingIntent } from "../lib/today"
import { AppSidebar } from "../components/app-sidebar"
import { PhoneTabBar } from "../components/phone-tab-bar"
import { QueueCountProvider } from "../components/queue-count"
import { QueueWorkspace } from "../components/queue-workspace"
import { proposedOne, rejectedReply } from "./fixtures/proposals"
import { queued } from "./fixtures/queue"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/navigation", () => ({
  usePathname: () => "/queue",
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}))
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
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
})

async function flush(action: () => void) {
  await act(() => Promise.resolve().then(action))
}

/** A gate whose pending list grows when a proposal lands, as the real one does. */
function stubGate(reply: unknown) {
  const pending: PendingIntent[] = [...queued]
  const approvalLoads = { count: 0 }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.endsWith("/proposals")) {
        if (reply === proposedOne)
          pending.push({ ...queued[0], id: "intent-approval-1" })
        return Promise.resolve(Response.json(reply))
      }
      if (url.endsWith("/decision")) {
        const id = pending.splice(0, 1)[0]?.id
        return Promise.resolve(
          Response.json({ intentId: id, state: "rejected" })
        )
      }
      if (url.endsWith("/approvals")) {
        approvalLoads.count += 1
        return Promise.resolve(Response.json({ intents: pending }))
      }
      return Promise.resolve(new Response(null, { status: 404 }))
    })
  )
  return approvalLoads
}

async function mount() {
  await flush(() =>
    root.render(
      <SidebarProvider>
        <QueueCountProvider>
          <AppSidebar />
          <PhoneTabBar />
          <QueueWorkspace />
        </QueueCountProvider>
      </SidebarProvider>
    )
  )
  await flush(() => {})
}

async function propose(text: string) {
  const field = container.querySelector("textarea")
  if (!field) throw new Error("Request textarea missing")
  await flush(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(field, text)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await flush(() => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  })
  await flush(() => {})
}

function queueLinkLabels(): (string | null)[] {
  return [...container.querySelectorAll<HTMLAnchorElement>("a")]
    .filter((a) => a.getAttribute("href") === "/queue")
    .map((a) => a.getAttribute("aria-label"))
}

describe("the Queue count after a proposal", () => {
  test("the sidebar and tab bar counts follow the Queue list without a navigation or focus change", async () => {
    stubGate(proposedOne)
    await mount()
    expect(queueLinkLabels()).toEqual(["Queue, 1 pending", "Queue, 1 pending"])
    expect(container.querySelector("header p")?.textContent).toBe("1 of 1")
    await propose("Remind me to call the plumber")
    // The card just asked for is the one that opens.
    expect(container.querySelector("header p")?.textContent).toBe("2 of 2")
    expect(queueLinkLabels()).toEqual(["Queue, 2 pending", "Queue, 2 pending"])
  })

  test("a reply that proposed nothing does not recount", async () => {
    const loads = stubGate(rejectedReply)
    await mount()
    const before = loads.count
    await propose("Do the thing")
    expect(loads.count).toBe(before)
  })
})

describe("the Queue count after a decision", () => {
  test("both counts clear when the last card is rejected", async () => {
    stubGate(proposedOne)
    await mount()
    expect(queueLinkLabels()).toEqual(["Queue, 1 pending", "Queue, 1 pending"])
    for (const label of ["Reject", "Reject without a reason"]) {
      const button = [...document.querySelectorAll("button")]
        .filter((candidate) => candidate.textContent?.startsWith(label))
        .at(-1)
      if (!button) throw new Error(`no ${label} button`)
      await flush(() => button.click())
      await flush(() => {})
    }
    expect(container.textContent).toContain("Queue clear.")
    expect(queueLinkLabels()).toEqual([null, null])
  })
})
