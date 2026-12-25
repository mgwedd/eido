// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { CoreApiBrief } from "@eido/schemas"
import {
  MorningBriefWarnings,
  MorningBriefSection,
} from "../components/morning-brief-card"
import { OpenThingProvider } from "../components/things/context"
import { NOW, briefWith, confirmCardResponse } from "./fixtures/today"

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
  open.mockReset()
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const tick = () => new Promise((r) => setTimeout(r, 0))

const open = vi.fn()

function show(brief: CoreApiBrief, size: "card" | "full" = "full") {
  const state = { status: "ready", brief } as const
  act(() => {
    root.render(
      <OpenThingProvider value={open}>
        {size === "card" ? (
          <MorningBriefWarnings state={state} now={NOW} bill={undefined} />
        ) : (
          <MorningBriefSection
            state={state}
            now={NOW}
            onRetry={() => undefined}
          />
        )}
      </OpenThingProvider>
    )
  })
}

const reply = (response: Response) =>
  vi.fn<typeof fetch>(() => Promise.resolve(response))

function bodyOf(call: Parameters<typeof fetch>): string {
  if (typeof call[1]?.body !== "string")
    throw new Error("expected a JSON string body")
  return call[1].body
}

const extractionRow = () =>
  container.querySelector<HTMLButtonElement>("[aria-label='Put off'] button")

const deferredLines: CoreApiBrief["lines"] = [
  {
    kind: "deferred",
    text: "Sed do eiusmod tempor (Incididunt)",
    ledger: { type: "obligation", id: "42" },
  },
  {
    kind: "deferred",
    text: "Ut enim ad minim veniam, due 2026-11-02",
    ledger: { type: "obligation", id: "7" },
  },
  {
    kind: "deferred",
    text: 'Confirm total: "$12.00"',
    ledger: { type: "extraction", id: "17" },
  },
]

test("lists every deferred obligation line as a link to its bill, in order", () => {
  show(briefWith(deferredLines))

  const links = [...container.querySelectorAll("[aria-label='Put off'] a")]
  expect(
    links.map((a) => [a.getAttribute("href"), a.textContent?.trim()])
  ).toEqual([
    ["/?open=bills&obligation=42", "Sed do eiusmod tempor (Incididunt)"],
    ["/?open=bills&obligation=7", "Ut enim ad minim veniam, due 2026-11-02"],
  ])
})

test("deferred rows carry no citation chip and stay out of the brief items", () => {
  show(briefWith(deferredLines))

  // Only the one cited body line has a document link.
  expect(container.querySelectorAll("a[href^='/?open=document']")).toHaveLength(
    1
  )
  const items = container.querySelector("[aria-label='Brief items']")
  expect(items?.textContent).toContain("Lorem ipsum dolor sit amet.")
  expect(items?.textContent).not.toContain("Sed do")
})

test("an extraction deferred line is a button in the same list, after the obligation links", () => {
  show(briefWith(deferredLines))

  const rows = [...container.querySelectorAll("[aria-label='Put off'] li")].map(
    (row) => row.querySelector("a, button")?.tagName
  )
  expect(rows).toEqual(["A", "A", "BUTTON"])
})

test("the list shows when the only deferred line is an extraction one", () => {
  show(briefWith([deferredLines[2]!]))

  expect(container.textContent).toContain("Put off")
  expect(extractionRow()?.textContent).toBe('Confirm total: "$12.00"')
})

test("an extraction line with a non-numeric id is not shown", () => {
  show(
    briefWith([
      {
        kind: "deferred",
        text: "Lorem ipsum",
        ledger: { type: "extraction", id: "x1" },
      },
    ])
  )

  expect(container.textContent).not.toContain("Put off")
})

test("clicking an extraction line posts its id and opens the card that waits", async () => {
  const fetchMock = reply(Response.json(confirmCardResponse, { status: 201 }))
  vi.stubGlobal("fetch", fetchMock)
  show(briefWith(deferredLines))

  await act(async () => {
    extractionRow()?.click()
    await tick()
  })

  expect(JSON.parse(bodyOf(fetchMock.mock.calls[0]!))).toEqual({
    extractionId: 17,
  })
  expect(open).toHaveBeenCalledExactlyOnceWith("waiting", {
    intent: "intent-extraction-fixture",
  })
})

test("the row is disabled while the request is open, so a double click posts once", async () => {
  const fetchMock = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}))
  vi.stubGlobal("fetch", fetchMock)
  show(briefWith(deferredLines))

  await act(async () => {
    extractionRow()?.click()
    extractionRow()?.click()
    await tick()
  })

  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(extractionRow()?.disabled).toBe(true)
})

test("a 401 signs the user out and does not navigate", async () => {
  vi.stubGlobal("fetch", reply(new Response(null, { status: 401 })))
  const replace = vi.fn()
  vi.stubGlobal("location", { pathname: "/", search: "", replace })
  show(briefWith(deferredLines))

  await act(async () => {
    extractionRow()?.click()
    await tick()
  })

  expect(replace).toHaveBeenCalledTimes(1)
  expect(open).not.toHaveBeenCalled()
})

test("a refused open stays on the page and re-enables the row", async () => {
  vi.stubGlobal(
    "fetch",
    reply(
      Response.json(
        { error: { code: "gate_unavailable", message: "Lorem ipsum" } },
        { status: 503 }
      )
    )
  )
  show(briefWith(deferredLines))

  await act(async () => {
    extractionRow()?.click()
    await tick()
  })

  expect(open).not.toHaveBeenCalled()
  expect(extractionRow()?.disabled).toBe(false)
})

test("says why the card did not open, under the row, until the next press", async () => {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockImplementationOnce(() => new Promise<Response>(() => {}))
  vi.stubGlobal("fetch", fetchMock)
  show(briefWith(deferredLines))
  const press = () =>
    act(async () => {
      extractionRow()?.click()
      await tick()
    })
  const note = () => extractionRow()?.nextElementSibling

  await press()
  expect(note()?.getAttribute("role")).toBe("alert")
  expect(note()?.textContent).toBe("Couldn't open it. Try again.")
  await press()
  expect(note()?.getAttribute("role")).toBe("status")
  expect(note()?.textContent).toBe("Already confirmed")
  await press()
  expect(note()).toBeNull()
})

test("a field to confirm in the main list opens its confirm card too", async () => {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json(confirmCardResponse, { status: 201 }))
  vi.stubGlobal("fetch", fetchMock)
  show(
    briefWith([
      {
        kind: "needs-you",
        text: 'Confirm amount: "$12.00"',
        ledger: { type: "extraction", id: "23" },
        source: { documentId: "b".repeat(64), span: { start: 0, end: 4 } },
      },
    ])
  )
  const row = () =>
    container.querySelector<HTMLButtonElement>(
      "[aria-label='Brief items'] button"
    )
  const press = () =>
    act(async () => {
      row()?.click()
      await tick()
    })

  await press()
  expect(
    container.querySelector("[aria-label='Brief items'] [role='status']")
      ?.textContent
  ).toBe("Already confirmed")
  await press()
  expect(JSON.parse(bodyOf(fetchMock.mock.calls[1]!))).toEqual({
    extractionId: 23,
  })
  expect(open).toHaveBeenCalledExactlyOnceWith("waiting", {
    intent: "intent-extraction-fixture",
  })
})

test("deferred section sits above the coverage line", () => {
  show(briefWith(deferredLines))

  const text = container.textContent ?? ""
  expect(text.indexOf("Put off")).toBeGreaterThan(
    text.indexOf("Lorem ipsum dolor sit amet.")
  )
  expect(text.indexOf("Put off")).toBeLessThan(
    text.indexOf("Looked through 4 new messages")
  )
})

test("gives each line its own row, linking replies and the counted rest to the replies list", () => {
  show(
    briefWith([
      {
        kind: "overdue",
        text: "Reply to Avery Quinn: Venue options, waiting 3 days",
        reply: true,
        ledger: { type: "obligation", id: "11" },
        source: { documentId: "b".repeat(64), span: { start: 0, end: 4 } },
      },
      {
        kind: "more",
        text: "12 more replies",
        count: 12,
        ledger: { type: "replies" },
      },
      {
        kind: "deferred",
        text: "Waiting on Blair Stone: Roof quote, for 5 days",
        reply: true,
        ledger: { type: "obligation", id: "12" },
      },
      {
        kind: "more",
        text: "4 more",
        count: 4,
        ledger: { type: "ledger" },
        deferred: true,
      },
    ])
  )

  const rows = (list: string) =>
    [...container.querySelectorAll(`${list} li`)].map((row) => [
      row
        .querySelector("a:not([href^='/?open=document'])")
        ?.getAttribute("href"),
      row.textContent?.replace(/\d+$/, ""),
    ])
  expect(rows("[aria-label='Brief items']")).toEqual([
    ["/?open=bills&obligation=10", "Lorem ipsum dolor sit amet."],
    ["/?open=replies", "Reply to Avery Quinn: Venue options, waiting 3 days"],
    ["/?open=replies", "12 more replies"],
  ])
  expect(rows("[aria-label='Put off']")).toEqual([
    ["/?open=replies", "Waiting on Blair Stone: Roof quote, for 5 days"],
    ["/?open=bills", "4 more"],
  ])
})

test("a card shows what is overdue with its source, and counts the rest of that", () => {
  const line = (
    id: string,
    kind: "due" | "overdue" = "overdue"
  ): CoreApiBrief["lines"][number] => ({
    kind,
    text: `Lorem ${id}`,
    ledger: { type: "obligation", id },
    source: { documentId: "b".repeat(64), span: { start: 0, end: 4 } },
  })
  show(
    briefWith([
      line("11"),
      line("12"),
      line("13"),
      line("14"),
      ...deferredLines,
    ]),
    "card"
  )
  expect(
    [...container.querySelectorAll("li")].map((li) => li.textContent)
  ).toEqual(["Lorem 111", "Lorem 122"])
  expect(container.querySelectorAll("a[href^='/?open=document']")).toHaveLength(
    2
  )
  expect(
    container.querySelector("a[href='/?open=day&full=1']")?.textContent
  ).toBe("2 more overdue")

  show(briefWith([line("11")]), "card")
  expect(container.querySelector("a[href='/?open=day&full=1']")).toBeNull()

  show(briefWith([line("11", "due")]), "card")
  expect(container.textContent).toBe("")
})

test("a card says nothing about a brief whose lines are all settled", () => {
  show({ ...briefWith([]), lines: [] }, "card")
  expect(container.textContent).toBe("")
})
