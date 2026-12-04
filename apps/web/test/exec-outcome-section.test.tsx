// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  ExecOutcomeSection,
  type NotRunRow,
} from "../components/exec-outcome-section"
import {
  FAILED_ID,
  REFUSED_ID,
  UNKNOWN_ID,
  failedRow,
  refusedRow,
  unknownRow,
} from "./fixtures/exec-outcome"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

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

type Reply = Response | "network"
type Gate = {
  /** The reply to each read of the list, in order; the last one repeats. */
  list: (() => Reply)[]
  retry?: () => Reply
}
const posts: string[] = []
function serve(gate: Gate) {
  posts.length = 0
  let reads = 0
  const impl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    let reply: Reply
    if (init?.method === "POST") {
      posts.push(url)
      reply = gate.retry?.() ?? new Response(null, { status: 500 })
    } else if (url === "/api/gate/executions/not-run") {
      const read = gate.list[Math.min(reads, gate.list.length - 1)]
      reads += 1
      reply = read?.() ?? new Response(null, { status: 500 })
    } else {
      reply = new Response(null, { status: 404 })
    }
    return reply === "network"
      ? Promise.reject(new TypeError("network"))
      : Promise.resolve(reply)
  })
  vi.stubGlobal("fetch", impl)
  return impl
}
const listing =
  (...rows: NotRunRow[]) =>
  () =>
    Response.json({ items: rows })
const listReads = (fetchMock: ReturnType<typeof serve>) =>
  fetchMock.mock.calls.filter(([u]) => u === "/api/gate/executions/not-run")
    .length

const onSettled = vi.fn()
async function render() {
  onSettled.mockReset()
  await act(async () => {
    root.render(<ExecOutcomeSection onSettled={onSettled} />)
    await new Promise((r) => setTimeout(r, 0))
  })
}
const items = () => [...container.querySelectorAll("li")]
const retryButtons = () =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].filter((b) =>
    b.getAttribute("aria-label")?.startsWith("Retry")
  )
const text = () => container.textContent ?? ""

test(
  "lists what the gate returns by outcome, with the kind and connector on each row",
  async () => {
    serve({ list: [listing(refusedRow, failedRow, unknownRow)] })
    await render()
    await waitUntil(() => items().length === 3, "rows never showed")
    expect(items().map((li) => li.dataset["outcome"])).toEqual([
      "refused",
      "failed",
      "unknown",
    ])
    expect(
      items().map((li) => li.querySelector("[data-kind]")?.textContent)
    ).toEqual(["Email · Send", "Calendar · Send invitation", "Email · Send"])
    expect(
      items().map((li) => li.querySelector("[data-connector]")?.textContent)
    ).toEqual(["Gmail", "Apple Calendar & Reminders", undefined])
    expect(container.querySelector("h2")?.textContent).toBe("Did not run · 3")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "reads the gate's list on its own, not the audit log or any intent's history",
  async () => {
    const fetchMock = serve({ list: [listing(refusedRow)] })
    await render()
    await waitUntil(() => items().length === 1, "row never showed")
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([
      "/api/gate/executions/not-run",
    ])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "offers Retry on a refused row only, and a link to the intent's history on every row",
  async () => {
    serve({ list: [listing(refusedRow, failedRow, unknownRow)] })
    await render()
    await waitUntil(() => items().length === 3, "rows never showed")
    expect(retryButtons().map((b) => b.getAttribute("aria-label"))).toEqual([
      `Retry #${REFUSED_ID.slice(0, 8)}`,
    ])
    expect(
      items().map((li) => li.querySelector("a")?.getAttribute("href"))
    ).toEqual([
      `/activity?intent=${REFUSED_ID}`,
      `/activity?intent=${FAILED_ID}`,
      `/activity?intent=${UNKNOWN_ID}`,
    ])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a refused row that is retried and runs leaves the list, announces it and re-reads the list and the audit log; a double tap sends one request",
  async () => {
    const fetchMock = serve({
      list: [listing(refusedRow), listing()],
      retry: () => Response.json({ id: REFUSED_ID, execution: "executed" }),
    })
    await render()
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(posts).toEqual([`/api/gate/executions/${REFUSED_ID}/retry`])
    expect(items()).toHaveLength(0)
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Sent. Moved to Done."
    )
    expect(onSettled).toHaveBeenCalledTimes(1)
    await waitUntil(() => listReads(fetchMock) === 2, "list never re-read")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a retry the gate refuses again keeps the row and Retry, and shows the code",
  async () => {
    serve({
      list: [listing(refusedRow)],
      retry: () => Response.json({ id: REFUSED_ID, execution: "refused" }),
    })
    await render()
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Still refused: policy_denied"
    )
    expect(retryButtons()[0]?.disabled).toBe(false)
    expect(onSettled).toHaveBeenCalledTimes(1)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a retry that ends unknown turns the row to unknown and takes Retry away",
  async () => {
    serve({
      list: [
        listing(refusedRow),
        listing({ ...refusedRow, outcome: "unknown" }),
      ],
      retry: () => Response.json({ id: REFUSED_ID, execution: "unknown" }),
    })
    await render()
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(items()[0]?.dataset["outcome"]).toBe("unknown")
    expect(retryButtons()).toHaveLength(0)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a 409 says it is no longer waiting, and the list is read again",
  async () => {
    const fetchMock = serve({
      list: [listing(refusedRow), listing()],
      retry: () => Response.json({ error: "already_decided" }, { status: 409 }),
    })
    await render()
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Not retried. It is no longer waiting to run."
    )
    expect(onSettled).toHaveBeenCalledTimes(1)
    await waitUntil(() => listReads(fetchMock) === 2, "list never re-read")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a 401 on retry sends the owner to unlock and does not settle",
  async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", { pathname: "/activity", search: "", replace })
    serve({
      list: [listing(refusedRow)],
      retry: () => new Response(null, { status: 401 }),
    })
    await render()
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(onSettled).not.toHaveBeenCalled()
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a 401 reading the list sends the owner to unlock",
  async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", { pathname: "/activity", search: "", replace })
    serve({ list: [() => new Response(null, { status: 401 })] })
    await render()
    await waitUntil(() => replace.mock.calls.length === 1, "no redirect")
    expect(items()).toHaveLength(0)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a failed read says so, and Check again reads the list once more and shows the row",
  async () => {
    serve({
      list: [() => new Response(null, { status: 500 }), listing(refusedRow)],
    })
    await render()
    await waitUntil(
      () => container.querySelector('[role="alert"]') !== null,
      "no error"
    )
    expect(items()).toHaveLength(0)
    const again = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Check again"
    )
    await act(async () => {
      again?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    await waitUntil(() => items().length === 1, "row never showed")
    expect(container.querySelector('[role="alert"]')).toBeNull()
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a failed re-read after a retry keeps the rows already shown",
  async () => {
    serve({
      list: [listing(refusedRow), () => new Response(null, { status: 500 })],
      retry: () => Response.json({ id: REFUSED_ID, execution: "refused" }),
    })
    await render()
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(items()).toHaveLength(1)
    expect(text()).not.toContain("Could not check")
  },
  WAITING_TEST_TIMEOUT_MS
)
