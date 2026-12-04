// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ExecOutcomeSection } from "../components/exec-outcome-section"
import {
  DONE_ID,
  FAILED_ID,
  REFUSED_ID,
  UNKNOWN_ID,
  audit,
  historyEndingIn,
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
  history?: Record<string, Reply | (() => Reply)>
  retry?: () => Reply
}
const posts: string[] = []
function serve(gate: Gate) {
  posts.length = 0
  const impl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    let reply: Reply
    if (init?.method === "POST") {
      posts.push(url)
      reply = gate.retry?.() ?? new Response(null, { status: 500 })
    } else {
      const id = /approvals\/([^/]+)\/history/.exec(url)?.[1] ?? ""
      const entry = gate.history?.[id]
      reply =
        typeof entry === "function"
          ? entry()
          : (entry ?? new Response(null, { status: 404 }))
    }
    return reply === "network"
      ? Promise.reject(new TypeError("network"))
      : Promise.resolve(reply)
  })
  vi.stubGlobal("fetch", impl)
  return impl
}

const onSettled = vi.fn()
async function render(entries: ReturnType<typeof audit>[]) {
  onSettled.mockReset()
  await act(async () => {
    root.render(<ExecOutcomeSection entries={entries} onSettled={onSettled} />)
    await new Promise((r) => setTimeout(r, 0))
  })
}
const items = () => [...container.querySelectorAll("li")]
const retryButtons = () =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].filter((b) =>
    b.getAttribute("aria-label")?.startsWith("Retry")
  )
const text = () => container.textContent ?? ""
const flush = () =>
  act(async () => void (await new Promise((r) => setTimeout(r, 0))))
const history = (id: string, last: "approved" | "failed" | "executed") =>
  Response.json(historyEndingIn(id, last))

test(
  "lists approved writes that did not run by their current state, and never an executed one",
  async () => {
    serve({
      history: {
        [REFUSED_ID]: history(REFUSED_ID, "approved"),
        [FAILED_ID]: history(FAILED_ID, "failed"),
        [UNKNOWN_ID]: history(UNKNOWN_ID, "approved"),
        [DONE_ID]: history(DONE_ID, "executed"),
      },
    })
    await render([
      audit(9, "execute.refused.policy_denied", REFUSED_ID),
      audit(8, "execute.failed.connector_error", FAILED_ID),
      audit(7, "execute.outcome_unknown", UNKNOWN_ID),
      audit(6, "execute.refused.policy_denied", DONE_ID),
    ])
    await waitUntil(() => items().length === 3, "rows never showed")
    expect(items().map((li) => li.dataset["outcome"])).toEqual([
      "refused",
      "failed",
      "unknown",
    ])
    expect(container.querySelector("h2")?.textContent).toBe("Did not run · 3")
    expect(text()).not.toContain(DONE_ID.slice(0, 8))
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "offers Retry on a refused row only, and a link to the intent's history on every row",
  async () => {
    serve({
      history: {
        [REFUSED_ID]: history(REFUSED_ID, "approved"),
        [FAILED_ID]: history(FAILED_ID, "failed"),
        [UNKNOWN_ID]: history(UNKNOWN_ID, "approved"),
      },
    })
    await render([
      audit(9, "execute.refused.policy_denied", REFUSED_ID),
      audit(8, "execute.failed.connector_error", FAILED_ID),
      audit(7, "execute.outcome_unknown", UNKNOWN_ID),
    ])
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
  "a refused row that is retried and runs leaves the list, announces it and re-reads the audit log; a double tap sends one request",
  async () => {
    serve({
      history: { [REFUSED_ID]: history(REFUSED_ID, "approved") },
      retry: () => Response.json({ id: REFUSED_ID, execution: "executed" }),
    })
    await render([audit(9, "execute.refused.policy_denied", REFUSED_ID)])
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
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a retry the gate refuses again keeps the row and Retry, and shows the code",
  async () => {
    serve({
      history: { [REFUSED_ID]: history(REFUSED_ID, "approved") },
      retry: () => Response.json({ id: REFUSED_ID, execution: "refused" }),
    })
    await render([audit(9, "execute.refused.policy_denied", REFUSED_ID)])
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
      history: { [REFUSED_ID]: history(REFUSED_ID, "approved") },
      retry: () => Response.json({ id: REFUSED_ID, execution: "unknown" }),
    })
    await render([audit(9, "execute.refused.policy_denied", REFUSED_ID)])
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
  "a 409 says it is no longer waiting and re-reads the audit log",
  async () => {
    serve({
      history: { [REFUSED_ID]: history(REFUSED_ID, "approved") },
      retry: () => Response.json({ error: "already_decided" }, { status: 409 }),
    })
    await render([audit(9, "execute.refused.policy_denied", REFUSED_ID)])
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Not retried. It is no longer waiting to run."
    )
    expect(onSettled).toHaveBeenCalledTimes(1)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a 401 on retry sends the owner to unlock and does not settle",
  async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", { pathname: "/activity", search: "", replace })
    serve({
      history: { [REFUSED_ID]: history(REFUSED_ID, "approved") },
      retry: () => new Response(null, { status: 401 }),
    })
    await render([audit(9, "execute.refused.policy_denied", REFUSED_ID)])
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
  "a 401 reading an intent's history sends the owner to unlock",
  async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", { pathname: "/activity", search: "", replace })
    serve({ history: { [REFUSED_ID]: new Response(null, { status: 401 }) } })
    await render([audit(9, "execute.refused.policy_denied", REFUSED_ID)])
    await waitUntil(() => replace.mock.calls.length === 1, "no redirect")
    expect(items()).toHaveLength(0)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a failed history lookup says so, and Check again reads it once more and shows the row",
  async () => {
    let up = false
    serve({
      history: {
        [REFUSED_ID]: () =>
          up
            ? history(REFUSED_ID, "approved")
            : new Response(null, { status: 500 }),
      },
    })
    await render([audit(9, "execute.refused.policy_denied", REFUSED_ID)])
    await waitUntil(
      () => container.querySelector('[role="alert"]') !== null,
      "no error"
    )
    expect(items()).toHaveLength(0)
    up = true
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
  "reads each intent's history once however often the audit rows are refreshed",
  async () => {
    const fetchMock = serve({
      history: { [REFUSED_ID]: history(REFUSED_ID, "approved") },
    })
    const first = [audit(9, "execute.refused.policy_denied", REFUSED_ID)]
    await render(first)
    await waitUntil(() => items().length === 1, "row never showed")
    const reads = fetchMock.mock.calls.length
    await act(async () => {
      root.render(
        <ExecOutcomeSection
          entries={[
            audit(10, "execute.refused.policy_denied", REFUSED_ID),
            ...first,
          ]}
          onSettled={onSettled}
        />
      )
      await new Promise((r) => setTimeout(r, 0))
    })
    await flush()
    expect(fetchMock.mock.calls.length).toBe(reads)
    expect(items()).toHaveLength(1)
  },
  WAITING_TEST_TIMEOUT_MS
)
