// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiBrief, CoreApiObligationList } from "@eido/schemas"
import { DueSoonCard } from "../components/due-soon-card"
import { LedgerView } from "../components/ledger-view"
import { MorningBriefCard } from "../components/morning-brief-card"
import type { ObligationChangeFailure } from "../lib/ledger"
import {
  looksPaidText,
  markPaidFailureMessage,
  notPaidKey,
  readNotPaid,
  setNotPaid,
  type LooksPaid,
} from "../lib/looks-paid"
import type { DueSoonEntry } from "../lib/today-due-soon"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const NOW = new Date(2026, 10, 1, 12) // Nov 1, 2026
const PAYMENT: LooksPaid = {
  amountCents: 18600,
  currency: "USD",
  payee: "RIVERSIDE ELEC BILLPAY",
  paidOn: "2026-10-28",
}
const TEXT = "Looks paid: $186.00 to RIVERSIDE ELEC BILLPAY on Oct 28"

const bill: DueSoonEntry = {
  id: 7,
  action: "Pay the electricity bill",
  party: "Riverside Electric",
  dueAt: "2026-10-30",
  direction: null,
  entity: { id: "e1", kind: "personal", name: "Personal", tag: "PERS" },
  source: { documentId: "a".repeat(64), span: { start: 0, end: 5 } },
  looksPaid: PAYMENT,
}
const unpaid: DueSoonEntry = {
  ...bill,
  id: 8,
  action: "Pay for water",
  looksPaid: undefined,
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
  localStorage.clear()
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  )
const answer = (status: "open" | "done") => json({ id: 7, status })

/** Buttons with this label, the table's and the phone list's. */
const buttons = (label: string) =>
  [...container.querySelectorAll("button")].filter(
    (b) => b.textContent === label
  )
async function press(label: string) {
  const [button] = buttons(label)
  if (button === undefined) throw new Error(`no "${label}" button`)
  await act(async () => {
    button.click()
    await flush()
  })
}
const count = (text: string) =>
  (container.textContent ?? "").split(text).length - 1

function renderDueSoon(onChanged?: () => void, first = bill) {
  act(() =>
    root.render(
      <DueSoonCard
        state={{ status: "ready", entries: [first, unpaid], entities: [] }}
        now={NOW}
        activeEntity="all"
        onSelectEntity={() => undefined}
        onRetry={() => undefined}
        onChanged={onChanged}
      />
    )
  )
}

describe("a bill that looks paid in Due soon", () => {
  test("says what was paid, to whom and when, and closes nothing by itself", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    renderDueSoon()
    await act(flush)
    // Once in the table and once in the phone list, on the one bill that has a payment.
    expect(count(TEXT)).toBe(2)
    expect(buttons("Mark as paid")).toHaveLength(2)
    expect(buttons("Mark as paid")[0]?.getAttribute("aria-label")).toBe(
      "Mark as paid: Pay the electricity bill"
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("Mark as paid sends the change core has, and can be undone on the spot", async () => {
    const onChanged = vi.fn()
    const fetchMock = vi.fn((url: string) =>
      answer(url.endsWith("/reopen") ? "open" : "done")
    )
    vi.stubGlobal("fetch", fetchMock)
    renderDueSoon(onChanged)

    await press("Mark as paid")
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/core/obligations/7/done",
    ])
    expect(count("Marked as paid.")).toBe(2)
    expect(count(TEXT)).toBe(0)
    expect(onChanged).toHaveBeenCalledTimes(1)

    await press("Undo")
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/core/obligations/7/reopen")
    expect(count("Marked as paid.")).toBe(0)
    expect(count(TEXT)).toBe(2)
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  test("a second press while saving sends nothing more", async () => {
    let finish: (r: Response) => void = () => undefined
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => (finish = resolve))
    )
    vi.stubGlobal("fetch", fetchMock)
    renderDueSoon()
    await press("Mark as paid")
    await press("Saving…")
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      finish(await answer("done"))
      await flush()
    })
    expect(count("Marked as paid.")).toBe(2)
  })

  test("a failed press says why and leaves the bill as it was", async () => {
    const onChanged = vi.fn()
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        json({ error: { code: "invalid_transition", message: "x" } }, 409)
      )
    )
    renderDueSoon(onChanged)
    await press("Mark as paid")
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "This bill was already changed somewhere else. Reload the page."
    )
    expect(count(TEXT)).toBe(2)
    expect(buttons("Mark as paid")).toHaveLength(2)
    expect(onChanged).not.toHaveBeenCalled()
  })

  test("a bill still open when the list is read again does not go on saying it is paid", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => answer("done"))
    )
    renderDueSoon()
    await press("Mark as paid")
    expect(count("Marked as paid.")).toBe(2)
    // Reopened on another device: core sends the bill, and its payment, again.
    renderDueSoon(undefined, { ...bill, looksPaid: { ...PAYMENT } })
    expect(count("Marked as paid.")).toBe(0)
    expect(count(TEXT)).toBe(2)
  })

  test("an undo that fails still says the bill is marked as paid", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.endsWith("/reopen")
          ? Promise.reject(new TypeError())
          : answer("done")
      )
    )
    renderDueSoon()
    await press("Mark as paid")
    await press("Undo")
    expect(count("Marked as paid.")).toBe(2)
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "Connection lost, so this may not be saved. Try again."
    )
  })

  test("Not paid sends nothing, can be undone, and is remembered on this device", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    renderDueSoon()
    await press("Not paid")
    expect(count("Kept open as not paid.")).toBe(2)
    expect(count(TEXT)).toBe(0)
    await press("Undo")
    expect(count(TEXT)).toBe(2)

    await press("Not paid")
    act(() => root.unmount())
    root = createRoot(container)
    renderDueSoon()
    expect(count(TEXT)).toBe(0)
    expect(buttons("Mark as paid")).toHaveLength(0)
    expect(count("Pay the electricity bill")).toBe(2)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("another payment later is a new suggestion", () => {
    setNotPaid(notPaidKey(7, { ...PAYMENT, paidOn: "2026-10-12" }), true)
    renderDueSoon()
    expect(count(TEXT)).toBe(2)
  })
})

describe("a bill that looks paid in the Ledger", () => {
  const row: CoreApiObligationList["obligations"][number] = {
    id: 7,
    action: bill.action,
    party: bill.party,
    dueAt: bill.dueAt,
    status: "open",
    direction: null,
    hasDraftIntent: false,
    updatedAt: null,
    entity: { id: "e1", name: "Personal", tag: "PERS" },
    source: bill.source,
    looksPaid: PAYMENT,
  }

  test("has the same line and buttons, and its status follows them", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input)
        if (url.endsWith("/done")) return answer("done")
        if (url.endsWith("/reopen")) return answer("open")
        return url.includes("/entities")
          ? json({ entities: [] })
          : json({ obligations: [row], nextOffset: null })
      })
    )
    await act(async () => {
      root.render(<LedgerView now={NOW} />)
      await flush()
    })
    const chips = () =>
      [...container.querySelectorAll("[data-slot=badge]")].map(
        (b) => b.textContent
      )
    expect(count(TEXT)).toBe(2)
    expect(chips()).toEqual(["Open", "Open"])
    await press("Mark as paid")
    expect(chips()).toEqual(["Done", "Done"])
    await press("Undo")
    expect(chips()).toEqual(["Open", "Open"])
  })
})

describe("a bill that looks paid in the morning brief", () => {
  const line = {
    kind: "overdue",
    text: "Pay the electricity bill: 2 days overdue",
    ledger: { type: "obligation", id: "7" },
    source: bill.source,
  } as const
  const brief: CoreApiBrief = {
    id: "brief-1",
    date: "2026-11-01",
    generatedAt: "2026-11-01T07:02:00.000Z",
    windowStart: "2026-10-31T07:00:00.000Z",
    windowEnd: "2026-11-01T07:00:00.000Z",
    lines: [
      { ...line, looksPaid: PAYMENT },
      {
        ...line,
        text: "Pay for water",
        ledger: { type: "obligation", id: "8" },
      },
      {
        kind: "deferred",
        text: "Pay for gas",
        ledger: { type: "obligation", id: "9" },
        looksPaid: PAYMENT,
      },
      { kind: "more", text: "2 more", count: 2, ledger: { type: "ledger" } },
    ],
    coverage: {
      messagesRead: 1,
      messagesTotal: 1,
      documentsRead: 0,
      documentsTotal: 0,
      windowStart: "2026-10-31T07:00:00.000Z",
      windowEnd: "2026-11-01T07:00:00.000Z",
      skipped: 0,
    },
    coverageLine: "Read 1 new message.",
  }
  const links = () =>
    [...container.querySelectorAll("a[href^='/ledger']")].map(
      (a) => a.textContent
    )

  test("keeps its line and says so, until the owner says it is not paid", () => {
    act(() =>
      root.render(
        <MorningBriefCard
          state={{ status: "ready", brief }}
          now={NOW}
          onRetry={() => undefined}
          onOpenQueue={() => undefined}
          onSignedOut={() => undefined}
        />
      )
    )
    expect(links()).toEqual([
      "Pay the electricity bill: 2 days overdue · looks paid Oct 28",
      "Pay for water",
      "2 more",
      "Pay for gas · looks paid Oct 28",
    ])
    act(() => setNotPaid(notPaidKey("7", PAYMENT), true))
    expect(links()[0]).toBe("Pay the electricity bill: 2 days overdue")
  })
})

describe("lib/looks-paid", () => {
  test("gives the year of a payment from another year", () => {
    expect(looksPaidText({ ...PAYMENT, paidOn: "2025-12-30" }, NOW)).toBe(
      "Looks paid: $186.00 to RIVERSIDE ELEC BILLPAY on Dec 30, 2025"
    )
  })

  test("keeps the newest 200 answers", () => {
    for (let id = 1; id <= 201; id++) setNotPaid(notPaidKey(id, PAYMENT), true)
    const kept = readNotPaid()
    expect(kept).toHaveLength(200)
    expect(kept[0]).toBe("2:2026-10-28")
    expect(kept.at(-1)).toBe("201:2026-10-28")
  })

  test.each(["not json", '{"a":1}', "[1,null]"])(
    "reads nothing from a store that holds %s",
    (raw) => {
      localStorage.setItem("eido-not-paid", raw)
      expect(readNotPaid()).toEqual([])
    }
  )

  test("works without storage: nothing is kept and nothing breaks", () => {
    const blocked = () => {
      throw new Error("blocked")
    }
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked })
    setNotPaid("7:2026-10-28", true)
    expect(readNotPaid()).toEqual([])
  })

  test.each([
    ["not_found", "This bill is gone. Reload the page."],
    ["unauthenticated", "Sign in again to change this bill."],
    ["forbidden", "You do not have access to change bills."],
    ["unreadable", "Eido could not save this. Try again."],
  ] satisfies [ObligationChangeFailure, string][])(
    "a %s failure says %s",
    (reason, message) => {
      expect(markPaidFailureMessage(reason)).toBe(message)
    }
  )
})
