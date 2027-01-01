// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ActivityView } from "../components/activity-view"
import { ThingTitleProvider } from "../components/things/context"
import {
  EXECUTED_ID,
  INTENT_ID,
  alertRow,
  autoRow,
  chainBroken,
  chainOk,
  contentCopyRow,
  documentOpenRow,
  entry,
  executedRow,
  executedUndoneRow,
  history,
  inferenceUseRow,
  remoteModelRow,
  instructionChangeRow,
  intentRow,
  refusedRow,
  rows,
  undoRow,
  undoneRow,
} from "./fixtures/activity"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url

/** What the rest of the view reads, with nothing wrong and nothing waiting. */
const quietly = (url: string): Response | null =>
  url === "/api/gate/executions/not-run"
    ? Response.json({ items: [] })
    : url === "/api/gate/connector-settings"
      ? Response.json({ connectors: [] })
      : url === "/api/gate/approvals"
        ? Response.json({ intents: [] })
        : null
type Handler = (url: string) => Response | Promise<Response> | "network"
function serve(handler: Handler) {
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const url = urlOf(input)
    const out = quietly(url) ?? handler(url)
    return out === "network"
      ? Promise.reject(new TypeError("network"))
      : Promise.resolve(out)
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}
const settle = () =>
  act(async () => void (await new Promise((r) => setTimeout(r, 0))))
let renders = 0
async function render(intentId?: string) {
  renders += 1
  await act(async () => {
    root.render(<ActivityView key={renders} intentId={intentId} />)
    await new Promise((r) => setTimeout(r, 0))
  })
}
const click = async (label: string) => {
  const button = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(label)
  )
  expect(button, label).toBeDefined()
  await act(async () => {
    button!.click()
    await new Promise((r) => setTimeout(r, 0))
  })
}
const page = (entries: unknown[], nextBefore?: number) =>
  Response.json({ entries, ...(nextBefore ? { nextBefore } : {}) })
const text = () => container.textContent ?? ""
const seqs = () =>
  [...container.querySelectorAll("li[data-kind] button time")].length

test("says that the record holds, and shows its rows newest first with real day headings", async () => {
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : page([intentRow, alertRow, refusedRow, autoRow])
  )
  await render()
  expect(container.querySelector("h1, h2")).toBeNull()
  expect(text()).toContain("The record is complete and unaltered, 1286 entries")
  expect(container.querySelectorAll("section h3").length).toBe(1)
  const actions = [...container.querySelectorAll("li")].map(
    (li) => li.dataset["kind"]
  )
  expect(actions).toEqual(["normal", "alert", "refused", "normal"])
  expect(text()).toContain("Alert")
  expect(text()).toContain("Refused")
  expect(text()).not.toContain(INTENT_ID)
  expect(text()).not.toContain("c41a7e09")
  for (const label of ["you", "eido on its own"])
    expect(text()).toContain(label)
  expect(container.textContent).not.toMatch(/undo/i)
})

test("every step of a change says which to-do it was about", async () => {
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : page([
          { ...executedRow, title: "Buy stamps" },
          { ...intentRow, title: "Buy stamps" },
          alertRow,
        ])
  )
  await render()
  const rows = [...container.querySelectorAll("li")].map((li) => li.textContent)
  expect(rows[0]).toContain("Buy stamps")
  expect(rows[1]).toContain("Buy stamps")
  expect(rows[2]).not.toContain("Buy stamps")
  expect(
    container.querySelector('button[aria-label="Undo: Buy stamps"]')
  ).not.toBeNull()
})

/** Opens every row, so what each one holds can be read. */
const openAll = () =>
  act(() => {
    for (const toggle of container.querySelectorAll<HTMLButtonElement>(
      "li button[aria-expanded=false]"
    ))
      toggle.click()
  })

test("the code, the id and the way to every step are in the opened row", async () => {
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : page([intentRow, autoRow])
  )
  await render()
  openAll()
  const [intent, other] = [...container.querySelectorAll("li")]
  expect(intent?.querySelector("dl")?.textContent).toContain(
    "intent.transition"
  )
  expect(intent?.querySelector("dl")?.textContent).toContain(INTENT_ID)
  expect(intent?.querySelector("a")?.getAttribute("href")).toBe(
    `/?open=done&intent=${INTENT_ID}`
  )
  expect(other?.querySelector("dl")?.textContent).toContain("message-batch-1")
  expect(other?.querySelector("a")).toBeNull()
})

const readRow = entry(140, {
  actor: "data-plane",
  displayActor: "auto",
  action: "things.read.lists",
  target: "things",
})
const showReads = async () => {
  const toggle = container.querySelector<HTMLElement>('[role="switch"]')
  await act(async () => {
    toggle?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  return toggle
}

test("asks for the actions first; Show what it read brings back every row and off hides them again", async () => {
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : url.includes("view=actions")
        ? page([{ ...intentRow, description: "You approved it" }])
        : page([readRow, intentRow])
  )
  await render()
  expect(text()).toContain("You approved it")
  expect(text()).not.toContain("Read Things lists")
  expect((await showReads())?.getAttribute("aria-checked")).toBe("true")
  expect(text()).toContain("Read Things lists")
  await showReads()
  expect(text()).not.toContain("Read Things lists")
})

test("a page asked for before Show what it read was pressed does not land in the new list", async () => {
  let release: (r: Response) => void = () => undefined
  const fetchMock = serve((url) => {
    if (url.includes("/audit/chain")) return Response.json(chainOk)
    if (url.includes("view=actions"))
      return url.includes("before=")
        ? new Promise<Response>((resolve) => (release = resolve))
        : page([intentRow], 120)
    return url.includes("before=")
      ? page([documentOpenRow])
      : page([readRow, intentRow], 120)
  })
  await render()
  await click("Load more")
  await showReads()
  release(page([refusedRow]))
  await settle()
  expect(text()).toContain("Read Things lists")
  expect(text()).not.toContain("Refused")
  // The next page is of the list on screen, and the abandoned one does not block it.
  await click("Load more")
  expect(urlOf(fetchMock.mock.lastCall?.[0] ?? "")).toBe(
    "/api/gate/audit?limit=50&before=120"
  )
  expect(text()).toContain("Viewed document")
})

test("a row opens to the exact time and the whole hash, and closes again", async () => {
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : page([documentOpenRow])
  )
  await render()
  const row = container.querySelector("li")
  const toggle = row?.querySelector<HTMLButtonElement>("button[aria-expanded]")
  expect(toggle?.getAttribute("aria-expanded")).toBe("false")
  expect(row?.textContent).not.toContain(documentOpenRow.detailHash)
  act(() => toggle?.click())
  expect(toggle?.getAttribute("aria-expanded")).toBe("true")
  expect(row?.querySelector("dl")?.textContent).toContain(
    documentOpenRow.detailHash
  )
  act(() => toggle?.click())
  expect(toggle?.getAttribute("aria-expanded")).toBe("false")
})

test("a question to a model outside eido says which one was asked, and that it was the owner's question", async () => {
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : page([remoteModelRow])
  )
  await render()
  const row = container.querySelector("li")
  expect(row?.getAttribute("data-kind")).toBe("normal")
  expect(row?.textContent).toMatch(
    /^Asked an outside AI.*Proton Lumo, for your question, /
  )
})

test("renders sensitive read and local AI access rows with human-readable labels and no content excerpts", async () => {
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : page([
          documentOpenRow,
          inferenceUseRow,
          contentCopyRow,
          instructionChangeRow,
        ])
  )
  await render()
  expect(text()).toContain("Viewed document")
  expect(text()).toContain("Local inference used")
  expect(text()).toContain("Copied text")
  expect(text()).toContain("Updated assistant instructions")

  // Verify raw action codes are replaced with human labels
  expect(text()).not.toContain("audit.access.document_open")
  expect(text()).not.toContain("audit.access.inference_use")
  expect(text()).not.toContain("audit.access.content_copy")
  expect(text()).not.toContain("audit.access.instruction_change")

  // Verify no raw subject text or sensitive excerpts are present
  openAll()
  expect(text()).toContain("hmac:v1:1:fingerprint:taggeddoc")
  expect(text()).not.toMatch(/excerpt|prompt|diagnosis|secret/i)
})

test("a broken chain is an alert naming the seq", async () => {
  serve((url) =>
    url.includes("/audit/chain") ? Response.json(chainBroken) : page([autoRow])
  )
  await render()
  const alert = container.querySelector('[role="alert"]')
  expect(alert?.textContent).toBe(
    "The record is broken at entry 1207. What comes after it can't be trusted."
  )
  expect(text()).not.toContain("unaltered")
})

test("an unreachable chain is never green and Retry re-checks", async () => {
  let fail = true
  const fetchMock = serve((url) =>
    url.includes("/audit/chain")
      ? fail
        ? "network"
        : Response.json(chainOk)
      : page([autoRow])
  )
  await render()
  expect(text()).toContain("Couldn't check the record")
  expect(text()).not.toContain("unaltered")
  fail = false
  await click("Retry")
  expect(text()).toContain("The record is complete and unaltered")
  expect(
    fetchMock.mock.calls.filter(([u]) => urlOf(u).includes("/audit/chain"))
  ).toHaveLength(2)
})

test("Check again re-fetches and never shows a stale green state while checking", async () => {
  let release: (r: Response) => void = () => undefined
  let calls = 0
  serve((url) => {
    if (!url.includes("/audit/chain")) return page([autoRow])
    calls += 1
    return calls === 1
      ? Response.json(chainOk)
      : new Promise<Response>((resolve) => (release = resolve))
  })
  await render()
  await click("Check again")
  expect(text()).toContain("Checking the record…")
  expect(text()).not.toContain("The record is complete and unaltered")
  act(() => release(Response.json(chainBroken)))
  await settle()
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
})

test("Load more passes the lowest seq, adds the next page without duplicates, then disappears", async () => {
  const first = rows(50, 51)
  const fetchMock = serve((url) => {
    if (url.includes("/audit/chain")) return Response.json(chainOk)
    return url.includes("before=51")
      ? page([first[49], ...rows(49, 1)])
      : page(first, 51)
  })
  await render()
  expect(seqs()).toBe(50)
  await click("Load more")
  const auditCalls = fetchMock.mock.calls
    .map(([u]) => urlOf(u))
    .filter((u) => u.includes("/audit?"))
  expect(auditCalls).toEqual([
    "/api/gate/audit?limit=50&view=actions",
    "/api/gate/audit?limit=50&before=51&view=actions",
  ])
  expect(seqs()).toBe(99)
  expect(
    [...container.querySelectorAll("button")].map((b) => b.textContent)
  ).not.toContain("Load more")
  // Renders 99 rows: well under a second alone, past the 5 s default on a loaded CI runner.
}, 30_000)

test("a failed Load more keeps the list and offers a retry", async () => {
  let fail = true
  serve((url) => {
    if (url.includes("/audit/chain")) return Response.json(chainOk)
    if (url.includes("before="))
      return fail ? new Response(null, { status: 500 }) : page(rows(1, 1))
    return page(rows(2, 2), 2)
  })
  await render()
  await click("Load more")
  expect(text()).toContain("Couldn't load more.")
  expect(seqs()).toBe(2)
  fail = false
  await click("Load more")
  expect(seqs()).toBe(3)
})

test("empty, error with Retry (chain banner still shown), and offline", async () => {
  serve((url) =>
    url.includes("/audit/chain") ? Response.json(chainOk) : page([])
  )
  await render()
  expect(text()).toContain("Nothing done yet.")

  let mode: "error" | "ok" = "error"
  serve((url) =>
    url.includes("/audit/chain")
      ? Response.json(chainOk)
      : mode === "error"
        ? new Response(null, { status: 500 })
        : page([autoRow])
  )
  await render()
  expect(text()).toContain("Couldn't load what eido did.")
  expect(text()).toContain("The record is complete and unaltered")
  mode = "ok"
  await click("Retry")
  expect(seqs()).toBe(1)

  serve(() => "network")
  await render()
  expect(text()).toContain("Offline. What eido did is not kept on this device.")
})

test("the only request that is not a GET is the undo, and nothing is stored on the device", async () => {
  const fetchMock = serve((url) =>
    url.endsWith("/undo")
      ? Response.json({ id: EXECUTED_ID, undone: true })
      : url.includes("/audit/chain")
        ? Response.json(chainOk)
        : page([executedRow, intentRow, alertRow], 100)
  )
  await render()
  await click("Load more")
  await click("Check again")
  await click("Undo")
  const writes = fetchMock.mock.calls.filter(
    ([, init]) => (init?.method ?? "GET") !== "GET"
  )
  expect(writes.map(([u, init]) => [urlOf(u), init?.method])).toEqual([
    [`/api/gate/executions/${EXECUTED_ID}/undo`, "POST"],
  ])
  expect(localStorage.length).toBe(0)
  expect(sessionStorage.length).toBe(0)
  expect(
    container.querySelector(
      "input:not([type=checkbox]), textarea, [contenteditable]"
    )
  ).toBeNull()
})

const auditGets = (fetchMock: ReturnType<typeof serve>) =>
  fetchMock.mock.calls.filter(([u]) => urlOf(u).includes("/audit?"))
const undoCalls = (fetchMock: ReturnType<typeof serve>) =>
  fetchMock.mock.calls.filter(([u]) => urlOf(u).endsWith("/undo"))
const undoButtons = () =>
  [...container.querySelectorAll("button")].filter(
    (b) => b.textContent === "Undo"
  )
/** What the executed fixture rows say. */
const DONE = "Did what was approved or allowed"
/** A row found by its words. */
const rowOf = (words: string) =>
  [...container.querySelectorAll("li")].find((li) =>
    li.textContent?.includes(words)
  )

test("Undo appears only on available rows; done rows say Undone; a double click issues one call", async () => {
  const fetchMock = serve((url) =>
    url.endsWith("/undo")
      ? new Promise<Response>(() => undefined)
      : url.includes("/audit/chain")
        ? Response.json(chainOk)
        : page([executedRow, undoneRow, intentRow, autoRow])
  )
  await render()
  expect(undoButtons()).toHaveLength(1)
  expect(rowOf(DONE)?.textContent).toMatch(/Undo$/)
  const statuses = [...container.querySelectorAll('li [role="status"]')].map(
    (el) => el.textContent
  )
  expect(statuses).toEqual(["Undone"])
  await act(async () => {
    const undo = undoButtons()[0]
    undo?.click()
    undo?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(undoCalls(fetchMock)).toHaveLength(1)
  expect(text()).toContain("Undoing…")
})

test("after Undo the row says Undone and the new audited entry appears", async () => {
  let undone = false
  const fetchMock = serve((url) => {
    if (url.endsWith("/undo")) {
      undone = true
      return Response.json({ id: EXECUTED_ID, undone: true })
    }
    if (url.includes("/audit/chain")) return Response.json(chainOk)
    return undone
      ? page([undoRow, executedUndoneRow, intentRow])
      : page([executedRow, intentRow])
  })
  await render()
  expect(text()).not.toContain("Undid a change")
  await click("Undo")
  expect(auditGets(fetchMock)).toHaveLength(2)
  expect(rowOf(DONE)?.textContent).toContain("Undone")
  expect(rowOf("Undid a change")).toBeDefined()
  expect(seqs()).toBe(3)
  expect(undoButtons()).toHaveLength(0)
})

test("a refused undo shows the error with Retry, re-reads the log once, keeps the list, and never retries alone", async () => {
  const fetchMock = serve((url) =>
    url.endsWith("/undo")
      ? Response.json({ error: "already_decided" }, { status: 409 })
      : url.includes("/audit/chain")
        ? Response.json(chainOk)
        : page([executedRow, intentRow, alertRow])
  )
  await render()
  await click("Undo")
  expect(rowOf(DONE)?.querySelector('[role="alert"]')?.textContent).toBe(
    "Couldn't undo."
  )
  expect(seqs()).toBe(3)
  expect(text()).not.toContain("Undone")
  expect(undoCalls(fetchMock)).toHaveLength(1)
  expect(auditGets(fetchMock)).toHaveLength(2)
  await click("Retry")
  expect(undoCalls(fetchMock)).toHaveLength(2)
})

test("an unconfirmed undo that the refreshed log shows as done becomes Undone", async () => {
  let posted = false
  serve((url) => {
    if (url.endsWith("/undo")) {
      posted = true
      return "network"
    }
    if (url.includes("/audit/chain")) return Response.json(chainOk)
    return posted ? page([undoRow, executedUndoneRow]) : page([executedRow])
  })
  await render()
  await click("Undo")
  expect(rowOf(DONE)?.textContent).toContain("Undone")
  expect(rowOf(DONE)?.querySelector('[role="alert"]')).toBeNull()
})

test("a failed refresh after an undo leaves the list as it was", async () => {
  let posted = false
  serve((url) => {
    if (url.endsWith("/undo")) {
      posted = true
      return Response.json({ id: EXECUTED_ID, undone: true })
    }
    if (url.includes("/audit/chain")) return Response.json(chainOk)
    return posted
      ? new Response(null, { status: 500 })
      : page([executedRow, intentRow])
  })
  await render()
  await click("Undo")
  expect(seqs()).toBe(2)
  expect(rowOf(DONE)?.textContent).toContain("Undone")
  expect(text()).not.toContain("Couldn't load what eido did.")
})

test("a 401 on undo, or on the refresh after it, sends the owner to unlock", async () => {
  const replace = vi.fn()
  vi.stubGlobal("location", { pathname: "/", search: "?open=done", replace })
  serve((url) =>
    url.endsWith("/undo")
      ? new Response(null, { status: 401 })
      : url.includes("/audit/chain")
        ? Response.json(chainOk)
        : page([executedRow])
  )
  await render()
  await click("Undo")
  expect(replace).toHaveBeenCalledTimes(1)

  replace.mockClear()
  let posted = false
  serve((url) => {
    if (url.endsWith("/undo")) {
      posted = true
      return Response.json({ id: EXECUTED_ID, undone: true })
    }
    if (url.includes("/audit/chain")) return Response.json(chainOk)
    return posted ? new Response(null, { status: 401 }) : page([executedRow])
  })
  await render()
  await click("Undo")
  expect(replace).toHaveBeenCalledTimes(1)
})

const HISTORY = `/api/gate/approvals/${INTENT_ID}/history`
/** Answers the steps of one change, and the record they come from. */
const serveSteps = (steps: () => Response, ...entries: unknown[]) =>
  serve((url) =>
    url === HISTORY
      ? steps()
      : url.includes("/audit?")
        ? page(entries)
        : new Response(null, { status: 404 })
  )

test("one change lists its steps in order, with when, who and why", async () => {
  const fetchMock = serveSteps(() => Response.json(history))
  await render(INTENT_ID)
  expect(fetchMock.mock.calls.map(([u]) => urlOf(u))).toContain(HISTORY)
  const items = [...container.querySelectorAll("ol > li")].map(
    (li) => li.textContent
  )
  expect(items).toHaveLength(2)
  // The record read here starts after it was asked for, so it does not say who did.
  expect(items[0]).toMatch(/^Asked forOct/)
  expect(items[1]).toMatch(/^ApprovedBy you, .*Reason: looks right$/)
  expect(container.querySelector('a[href="/?open=done"]')).not.toBeNull()
  expect(localStorage.length).toBe(0)
})

test("a change that lapsed says so and why, not that it was turned down", async () => {
  serveSteps(() =>
    Response.json({
      ...history,
      entries: [
        { ...history.entries[0], reason: "renewed" },
        {
          ...history.entries[1],
          to: "rejected",
          actor: "system",
          reason: "lapsed_waited",
        },
      ],
    })
  )
  await render(INTENT_ID)
  const items = [...container.querySelectorAll("ol > li")].map(
    (li) => li.textContent
  )
  expect(items[0]).toMatch(/You asked for it again$/)
  expect(items[1]).toMatch(/^LapsedBy eido, .*\. It waited too long$/)
})

test.each([
  ["eido", ["intent.proposed"]],
  ["Claude", ["intent.remote_proposed", "intent.proposed"]],
])(
  "a change that %s asked for says so in its first step",
  async (who, asked) => {
    serveSteps(
      () => Response.json(history),
      ...asked.map((action, index) =>
        entry(110 - index, {
          actor: "data-plane",
          displayActor: "auto",
          action,
          target: INTENT_ID,
        })
      )
    )
    await render(INTENT_ID)
    expect(container.querySelector("ol > li")?.textContent).toContain(
      `Asked forBy ${who}, `
    )
  }
)

test("an undone change ends as undone, not as done a second time", async () => {
  serveSteps(() =>
    Response.json({
      ...history,
      entries: [
        { ...history.entries[1], from: "approved", to: "executed" },
        {
          ...history.entries[1],
          from: "executed",
          to: "executed",
          actor: "executor",
          reason: "undone",
        },
      ],
    })
  )
  await render(INTENT_ID)
  const last = container.querySelector("ol > li:last-child")
  expect(last?.textContent).toMatch(/^UndoneOct 18, 2026, /)
  expect(last?.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe(
    "past"
  )
})

test("a change that still waits says that it waits for the owner", async () => {
  serveSteps(() =>
    Response.json({
      ...history,
      entries: [
        history.entries[0],
        { ...history.entries[1], to: "pending", actor: "policy" },
      ],
    })
  )
  await render(INTENT_ID)
  expect(container.querySelector("ol > li:last-child")?.textContent).toMatch(
    /^Waits for youBy your rules, /
  )
})

test("one change is named, and can be undone there", async () => {
  const change = {
    ...executedRow,
    target: INTENT_ID,
    description: "Marked 4 messages read in Gmail",
  }
  let undone = false
  const fetchMock = serve((url) => {
    if (url.endsWith("/undo")) {
      undone = true
      return Response.json({ id: INTENT_ID, undone: true })
    }
    if (url === HISTORY) return Response.json(history)
    return url.includes("/audit?")
      ? page([{ ...change, undo: undone ? "done" : "available" }, autoRow])
      : new Response(null, { status: 404 })
  })
  const titles: (string | null)[] = []
  await act(async () => {
    root.render(
      <ThingTitleProvider value={(title) => void titles.push(title)}>
        <ActivityView intentId={INTENT_ID} />
      </ThingTitleProvider>
    )
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(titles.at(-1)).toBe("Marked 4 messages read in Gmail")
  expect(undoButtons()).toHaveLength(1)
  await click("Undo")
  expect(undoCalls(fetchMock)).toHaveLength(1)
  expect(text()).toContain("Undone")
})

test("no steps says so; a failed read says so and Retry recovers", async () => {
  serveSteps(() => Response.json({ intentId: INTENT_ID, entries: [] }))
  await render(INTENT_ID)
  expect(text()).toContain("No steps recorded.")

  let fail = true
  serve((url) =>
    url === HISTORY
      ? fail
        ? new Response(null, { status: 500 })
        : Response.json(history)
      : Response.json(url.includes("/audit?") ? { entries: [] } : { items: [] })
  )
  await render(INTENT_ID)
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Couldn't load the steps."
  )
  fail = false
  await click("Retry")
  expect(container.querySelectorAll("ol > li")).toHaveLength(2)
})
