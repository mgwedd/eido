// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { QueueView } from "../components/queue-view"
import { OpenThingProvider } from "../components/things/context"
import { queued } from "./fixtures/queue"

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

const open = vi.fn()

function stub(list: Response | Error) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      list instanceof Error ? Promise.reject(list) : Promise.resolve(list)
    )
  )
}

async function render(): Promise<HTMLElement> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  await act(async () => {
    createRoot(container).render(
      <OpenThingProvider value={open}>
        <QueueView />
      </OpenThingProvider>
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return container
}

afterEach(() => {
  open.mockReset()
  vi.unstubAllGlobals()
  document.body.innerHTML = ""
})

describe("Queue states", () => {
  test("with nothing waiting it says so and opens what eido did", async () => {
    stub(Response.json({ intents: [] }))
    const view = await render()
    expect(view.querySelector('[role="status"]')?.textContent).toBe(
      "Nothing is waiting"
    )
    expect(
      [...view.querySelectorAll("[data-mark]")].map((mark) =>
        mark.getAttribute("data-mark")
      )
    ).toEqual(["so"])
    act(() => view.querySelector("button")?.click())
    expect(open).toHaveBeenCalledWith("done")
  })

  test("gate unreachable shows an alert and Retry", async () => {
    stub(new TypeError("network"))
    const view = await render()
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't load what waits for you."
    )
    expect(view.textContent).toContain("Try again")
  })

  test("a pending intent opens, and its action stays disabled until the payload loads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.endsWith("/approvals")
            ? Response.json({ intents: queued })
            : new Response(null, { status: 500 })
        )
      )
    )
    const view = await render()
    expect(view.querySelector("article h3")?.textContent).toBe("Email · Reply")
    expect(view.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn't read what it would do."
    )
    const approve = [...view.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Send")
    )
    expect(approve?.disabled).toBe(true)
  })
})
