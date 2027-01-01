// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  ExecOutcomeSection,
  useNotRun,
  type NotRunRow,
} from "../components/exec-outcome-section"
import { OpenThingProvider } from "../components/things/context"
import {
  FAILED_ID,
  REFUSED_ID,
  UNKNOWN_ID,
  failedRow,
  refusedRow,
  unknownRow,
} from "./fixtures/exec-outcome"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"

vi.mock("../components/altered-approval", () => ({
  AlteredApproval: ({
    intentId,
    onSettled: settle,
  }: {
    intentId: string
    onSettled: () => void
  }) => (
    <button type="button" onClick={settle}>
      Altered {intentId}
    </button>
  ),
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

/** The section with the list it reads. */
function Listed({
  onSettled,
  ...props
}: Omit<Parameters<typeof ExecOutcomeSection>[0], "state"> & {
  onSettled: () => void
}) {
  return <ExecOutcomeSection state={useNotRun(onSettled)} {...props} />
}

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
const bodies: unknown[] = []
function serve(gate: Gate) {
  posts.length = 0
  bodies.length = 0
  let reads = 0
  const impl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    let reply: Reply
    if (init?.method === "POST") {
      posts.push(url)
      bodies.push(init.body)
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
    root.render(<Listed startOpen onSettled={onSettled} />)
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
      items().map((li) => li.querySelector("[data-name]")?.textContent)
    ).toEqual(["Email · Send", "Calendar · Send invitation", "Email · Send"])
    expect(items()[0]?.textContent).toContain("Gmail")
    expect(items()[1]?.textContent).toContain("Apple Calendar")
    expect(container.querySelector("ul")?.getAttribute("aria-label")).toBe(
      "Did not run, 3"
    )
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
  "offers Retry on a refused row only, and the way to every step on every row",
  async () => {
    serve({ list: [listing(refusedRow, failedRow, unknownRow)] })
    await render()
    await waitUntil(() => items().length === 3, "rows never showed")
    expect(retryButtons().map((b) => b.getAttribute("aria-label"))).toEqual([
      "Retry: Email · Send",
    ])
    expect(
      items().map((li) => li.querySelector("a")?.getAttribute("href"))
    ).toEqual([
      `/?open=done&intent=${REFUSED_ID}`,
      `/?open=done&intent=${FAILED_ID}`,
      `/?open=done&intent=${UNKNOWN_ID}`,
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
      "Email · Send went through."
    )
    expect(onSettled).toHaveBeenCalledTimes(1)
    await waitUntil(() => listReads(fetchMock) === 2, "list never re-read")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a retry that goes on after the reply is said to run, not to have gone through",
  async () => {
    serve({
      list: [listing(refusedRow), listing()],
      retry: () => Response.json({ id: REFUSED_ID, execution: "running" }),
    })
    await render()
    await waitUntil(() => retryButtons().length === 1, "no Retry")
    await act(async () => {
      retryButtons()[0]?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(items()).toHaveLength(0)
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Email · Send is running now."
    )
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a retry the gate refuses again keeps the row and Retry, and says so",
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
      "Retried. It still did not run."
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
    vi.stubGlobal("location", { pathname: "/", search: "?open=done", replace })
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
    vi.stubGlobal("location", { pathname: "/", search: "?open=done", replace })
    serve({ list: [() => new Response(null, { status: 401 })] })
    await render()
    await waitUntil(() => replace.mock.calls.length === 1, "no redirect")
    expect(items()).toHaveLength(0)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a failed read says so, and Retry reads the list once more and shows the row",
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
      (b) => b.textContent === "Retry"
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
    expect(text()).not.toContain("Couldn't check")
  },
  WAITING_TEST_TIMEOUT_MS
)

const settleButton = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === label
  )
const press = async (label: string) => {
  await act(async () => {
    settleButton(label)?.click()
    settleButton(label)?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
}

test(
  "an unknown row takes the owner's answer once, leaves the list and says so",
  async () => {
    const fetchMock = serve({
      list: [listing(unknownRow), listing()],
      retry: () => Response.json({ id: UNKNOWN_ID, state: "executed" }),
    })
    await render()
    await waitUntil(() => settleButton("It happened") !== undefined, "no row")
    await press("It happened")
    await waitUntil(() => items().length === 0, "the row never left")
    expect(posts).toEqual([`/api/gate/executions/${UNKNOWN_ID}/resolve`])
    expect(bodies).toEqual(['{"happened":true}'])
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Saved as done."
    )
    expect(listReads(fetchMock)).toBe(2)
    expect(onSettled).toHaveBeenCalledTimes(1)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "It didn't sends the other answer",
  async () => {
    serve({
      list: [listing(unknownRow), listing()],
      retry: () => Response.json({ id: UNKNOWN_ID, state: "failed" }),
    })
    await render()
    await waitUntil(() => settleButton("It didn't") !== undefined, "no row")
    await press("It didn't")
    await waitUntil(() => items().length === 0, "the row never left")
    expect(bodies).toEqual(['{"happened":false}'])
    expect(text()).toContain("Saved as not done.")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a lost reply is checked against the list: gone means saved",
  async () => {
    serve({
      list: [listing(unknownRow), listing()],
      retry: () => "network",
    })
    await render()
    await waitUntil(() => settleButton("It happened") !== undefined, "no row")
    await press("It happened")
    await waitUntil(() => items().length === 0, "the row never left")
    expect(text()).toBe("That one is settled now.")
    expect(onSettled).toHaveBeenCalledTimes(1)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a lost reply with the row still listed keeps it and offers the answer again",
  async () => {
    serve({ list: [listing(unknownRow)], retry: () => "network" })
    await render()
    await waitUntil(() => settleButton("It happened") !== undefined, "no row")
    await press("It happened")
    await waitUntil(
      () => container.querySelector('[role="alert"]') !== null,
      "no word on the answer"
    )
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Your answer was not saved. Try again."
    )
    expect(settleButton("It happened")?.disabled).toBe(false)
    expect(onSettled).not.toHaveBeenCalled()
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "only an unknown row the gate can settle offers the answer",
  async () => {
    serve({
      list: [
        listing(refusedRow, failedRow, {
          ...unknownRow,
          code: "changed_during_execution",
        }),
      ],
    })
    await render()
    await waitUntil(() => items().length === 3, "rows never showed")
    expect(settleButton("It happened")).toBeUndefined()
    expect(settleButton("It didn't")).toBeUndefined()
  },
  WAITING_TEST_TIMEOUT_MS
)

test("in a card the rows are closed, and the ones past the limit are at full size", async () => {
  serve({ list: [listing(refusedRow, failedRow, unknownRow)] })
  await act(async () => {
    root.render(<Listed limit={2} onSettled={onSettled} />)
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(items()).toHaveLength(2)
  expect(retryButtons()).toHaveLength(0)
  expect(
    container.querySelector("a[href='/?open=done&full=1']")?.textContent
  ).toBe("1 more that did not run")
  const row = items()[0]?.querySelector<HTMLButtonElement>("button")
  act(() => row?.click())
  expect(row?.getAttribute("aria-expanded")).toBe("true")
  expect(retryButtons()).toHaveLength(1)
  act(() => row?.click())
  expect(retryButtons()).toHaveLength(0)
})

test("one change alone leaves the others out", async () => {
  serve({ list: [listing(refusedRow, failedRow)] })
  await act(async () => {
    root.render(<Listed intentId={FAILED_ID} onSettled={onSettled} />)
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(items().map((li) => li.dataset["outcome"])).toEqual(["failed"])
})

test("one that was altered after its approval opens to what changed, and settling it reads the list again", async () => {
  const altered = { ...refusedRow, code: "hash_mismatch" }
  const fetchMock = serve({ list: [listing(altered), listing()] })
  await render()
  expect(items()[0]?.textContent).toContain("Blocked, it had been altered")
  // The two versions decide it: running it again as it stands is not offered.
  expect(retryButtons()).toHaveLength(0)
  expect(container.querySelector("[data-outcome-text]")).toBeNull()
  const settle = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === `Altered ${REFUSED_ID}`
  )
  await act(async () => {
    settle?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(items()).toHaveLength(0)
  expect(listReads(fetchMock)).toBe(2)
  expect(onSettled).toHaveBeenCalledTimes(1)
})

test("a row says which item it is about, and what Things says became of it", async () => {
  const impl = serve({
    list: [
      listing(
        { ...failedRow, kind: "things.add_todo", title: "Buy stamps" },
        { ...unknownRow, kind: "things.complete_todo", thingsTodoId: "t-1" },
        refusedRow
      ),
    ],
  })
  const gate = impl.getMockImplementation()
  impl.mockImplementation((input, init) =>
    (input instanceof Request ? input.url : input.toString()).startsWith(
      "/api/core/things/todos?ids=t-1"
    )
      ? Promise.resolve(
          Response.json({
            todos: [
              { id: "t-1", title: "Water the ferns", status: "completed" },
            ],
          })
        )
      : (gate?.(input, init) ?? Promise.reject(new Error("no gate")))
  )
  await render()
  await waitUntil(
    () => text().includes("Water the ferns"),
    "Things never named the to-do"
  )
  expect(
    items().map((li) => li.querySelector("[data-name]")?.textContent)
  ).toEqual([
    "Buy stamps",
    "Water the ferns · Already completed in Things",
    "Email · Send",
  ])
})

test("one that lapsed before it ran offers no Retry but a new proposal, which opens to approve", async () => {
  const waited = {
    ...failedRow,
    kind: "email.send",
    connector: "gmail",
    code: "lapsed_waited",
    title: "Quote for the roof",
  }
  const began = { ...unknownRow, outcome: "failed", code: "lapsed_event_began" }
  serve({
    list: [listing(waited, began as NotRunRow)],
    retry: () =>
      Response.json({
        intentId: "new-1",
        kind: "email.send",
        party: "eido",
        origin: "reactive",
        state: "pending",
        payload: "{}",
        payloadHash: createHash("sha256").update("{}").digest("hex"),
        nonce: "n".repeat(43),
        documentIds: [],
      }),
  })
  const open = vi.fn()
  await act(async () => {
    root.render(
      <OpenThingProvider value={open}>
        <Listed startOpen onSettled={onSettled} />
      </OpenThingProvider>
    )
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(items()[0]?.textContent).toContain(
    "Lapsed. It waited too long. Nothing was done."
  )
  expect(retryButtons()).toHaveLength(0)
  const again = [...container.querySelectorAll("button")].filter(
    (b) => b.textContent === "Propose again"
  )
  // The other one's event has begun.
  expect(again.map((b) => b.getAttribute("aria-label"))).toEqual([
    "Propose again: Quote for the roof",
  ])
  act(() => again[0]?.click())
  await waitUntil(() => open.mock.calls.length > 0, "nothing opened")
  expect(posts).toEqual([`/api/gate/approvals/${FAILED_ID}/again`])
  expect(open).toHaveBeenCalledWith("waiting", { intent: "new-1" })
})

test("emails that did not run are told apart by who they go to, in the row and on its buttons", async () => {
  const to = ["dana@example.invalid", "office@example.invalid"]
  serve({
    list: [
      listing(
        ...to.map((address, index) => ({
          ...refusedRow,
          id: `row-${String(index)}`,
          title: `Email to ${address}`,
        }))
      ),
    ],
  })
  await render()
  expect(
    items().map((li) => li.querySelector("[data-name]")?.textContent)
  ).toEqual(to.map((address) => `Email to ${address}`))
  for (const address of to)
    expect(
      container.querySelector(`button[aria-label="Retry: Email to ${address}"]`)
    ).not.toBeNull()
})
