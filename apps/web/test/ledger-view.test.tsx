// @vitest-environment happy-dom
import { describe, expect, test } from "vitest"
import { LedgerView } from "../components/ledger-view"
import { useWorkChanged } from "../hooks/use-work-changed"
import type { Obligation } from "./fixtures/ledger"
import {
  bill,
  businesses,
  DOC,
  NOW,
  PERSONAL,
  PROPERTY,
  reply,
} from "./fixtures/ledger"
import { describeStates } from "./render-states"
import { answerFetch, cardPage, NETWORK_DOWN, refusal } from "./thing-harness"
import { waitUntil } from "./wait-until"

const page = cardPage()

const listed = (
  rows: readonly Obligation[],
  nextOffset: number | null = null
) =>
  answerFetch(({ path, method }) =>
    path === "/api/core/entities"
      ? businesses
      : method === "POST"
        ? { id: 1, status: path.endsWith("/reopen") ? "open" : "done" }
        : { obligations: rows, nextOffset }
  )
const lists = (asked: ReturnType<typeof answerFetch>) =>
  asked
    .filter(({ path }) => path === "/api/core/obligations")
    .map(({ query }) => query)
const rows = () => page.rows("Bills and dates")

describe("the ledger, full size", () => {
  test("a row says when, whose and from where, with a mark for how it stands", async () => {
    listed([
      bill(1, { action: "Slip fee", dueAt: "2026-10-20" }),
      bill(2, { action: "Fuel", status: "done" }),
      bill(3, {
        action: "Renew the permit",
        party: null,
        dueAt: null,
        amount: undefined,
        status: "dismissed",
        entity: PERSONAL,
        source: { documentId: DOC, span: { start: 0, end: 4 } },
      }),
      reply(4, { hasDraftIntent: true }),
      reply(5, { direction: "waiting", dueAt: "2026-10-30" }),
    ])
    await page.show(<LedgerView now={NOW} />)
    expect(rows()).toEqual([
      "Slip feeHarbor Marina, 2 days overdue · Property · Slip statement$412.80Paid",
      "FuelHarbor Marina, Paid · Property · Slip statement$412.80Undo",
      "Renew the permitDismissed · Personal · Source",
      "Reply to Kai Mercer: Dinner on SundayKai Mercer, 2 days overdue · Draft ready · Property · Dinner on SundayDone",
      "Reply to Kai Mercer: Dinner on SundayKai Mercer, Oct 30 · in 8 days · Waiting on them · Property · Dinner on SundayDone",
    ])
    expect(
      [...page.el().querySelectorAll("li [data-mark]")].map((dot) =>
        dot.getAttribute("data-mark")
      )
    ).toEqual(["stopped", "so", "past", "stopped", "past"])
    expect(page.href("Source of Slip fee")).toBe(
      `/?open=document&id=${DOC}&start=10&end=50`
    )
    expect(page.href("Slip fee")).toBe("/?open=bills&obligation=1&full=1")
  })

  test("a bill closed before can be opened again", async () => {
    const asked = listed([bill(1, { action: "Fuel", status: "done" })])
    await page.show(<LedgerView initialStatus="done" now={NOW} />)
    await page.press("Undo: Fuel")
    expect(asked.at(-1)?.path).toBe("/api/core/obligations/1/reopen")
    expect(page.find("Paid: Fuel")).toHaveLength(1)
  })

  test("shows what is open until the owner filters by status and business", async () => {
    const asked = listed([bill(1)])
    await page.show(<LedgerView now={NOW} />)
    expect(lists(asked)).toEqual([{ status: "open", limit: "50" }])
    await page.press("Dismissed")
    await page.press("Property")
    await page.press("All")
    expect(lists(asked).slice(1)).toEqual([
      { status: "dismissed", limit: "50" },
      { status: "dismissed", limit: "50", entity: PROPERTY.id },
      { limit: "50", entity: PROPERTY.id },
    ])
    expect(page.get("Property").getAttribute("aria-pressed")).toBe("true")
  })

  test("starts from the filters of its address, and ignores a status eido has not", async () => {
    const asked = listed([])
    await page.show(
      <LedgerView initialEntity={PERSONAL.id} initialStatus="paid" now={NOW} />
    )
    expect(lists(asked)).toEqual([
      { entity: PERSONAL.id, status: "open", limit: "50" },
    ])
    expect(page.text()).toContain("Nothing here with these filters.")
  })

  test("Load more adds the next page; a failure keeps the rows and can be tried again", async () => {
    let up = true
    const asked = answerFetch(({ path, query }) => {
      if (path === "/api/core/entities") return businesses
      if (query["offset"] === undefined)
        return { obligations: [bill(1)], nextOffset: 50 }
      return up ? { obligations: [bill(2)], nextOffset: null } : NETWORK_DOWN
    })
    await page.show(<LedgerView now={NOW} />)
    up = false
    await page.press("Load more")
    expect(page.alert()).toBe("Couldn't load more.")
    expect(rows()).toHaveLength(1)
    up = true
    await page.press("Load more")
    expect(rows()).toHaveLength(2)
    expect(page.find("Load more")).toHaveLength(0)
    // Read again now, the second page would go away under the owner.
    const before = asked.length
    await page.comeBack()
    expect(asked).toHaveLength(before)
  })

  test("a change in another card is read into all the pages shown, and none goes away", async () => {
    let action = "Bill 2"
    const asked = answerFetch(({ path, query }) => {
      if (path === "/api/core/entities") return businesses
      return query["offset"] === undefined
        ? { obligations: [bill(1)], nextOffset: 50 }
        : { obligations: [bill(2, { action })], nextOffset: null }
    })
    function Other() {
      return <button onClick={useWorkChanged()}>Decide</button>
    }
    await page.show(
      <>
        <LedgerView now={NOW} />
        <Other />
      </>
    )
    await page.press("Load more")
    action = "Bill 2, moved"
    const before = lists(asked).length
    await page.press("Decide")
    await waitUntil(
      () => rows()[1]?.startsWith("Bill 2, moved") === true,
      "the second page was not read again"
    )
    expect(rows()).toHaveLength(2)
    expect(lists(asked).slice(before)).toEqual([
      { status: "open", limit: "50" },
      { status: "open", limit: "50", offset: "50" },
    ])
  })

  test("a page asked for before a filter changed is not added to the new list", async () => {
    let answer: (page: unknown) => void = () => undefined
    answerFetch(({ path, query }) => {
      if (path === "/api/core/entities") return businesses
      if (query["offset"] !== undefined)
        return new Promise((resolve) => (answer = resolve))
      return { obligations: [bill(1)], nextOffset: 50 }
    })
    await page.show(<LedgerView now={NOW} />)
    await page.press("Load more")
    expect(page.get("Loading more…")).toHaveProperty("disabled", true)
    await page.press("Done")
    answer({ obligations: [bill(2)], nextOffset: null })
    await page.settle()
    expect(rows()).toHaveLength(1)
  })

  test("the business filter comes back once core answers again", async () => {
    let up = false
    answerFetch(({ path }) =>
      path === "/api/core/entities"
        ? up
          ? businesses
          : refusal("internal", 500)
        : { obligations: [bill(1)], nextOffset: null }
    )
    await page.show(<LedgerView now={NOW} />)
    expect(page.find("Property")).toHaveLength(0)
    up = true
    await page.comeBack()
    expect(page.find("Property")).toHaveLength(1)
  })
})

const empty = () => {
  answerFetch(() => ({ obligations: [], nextOffset: null }))
}
const settle = async () => {
  await page.settle()
  await page.settle()
}
describeStates("ledger states", [
  {
    state: "loading",
    render: () => <LedgerView now={NOW} />,
    role: "status",
    message: "Loading bills and dates…",
  },
  {
    state: "nothing at all",
    render: () => {
      empty()
      return <LedgerView initialStatus="all" now={NOW} />
    },
    settle,
    role: "status",
    message: "No bills or dates yet.",
  },
  {
    state: "nothing open",
    render: () => {
      empty()
      return <LedgerView now={NOW} />
    },
    settle,
    role: "status",
    message: "No open bills or dates.",
  },
  {
    state: "nothing done",
    render: () => {
      empty()
      return <LedgerView now={NOW} initialStatus="done" />
    },
    settle,
    role: "status",
    message: "Nothing here with these filters.",
  },
  {
    state: "error",
    fetch: { kind: "response", status: 503 },
    render: () => <LedgerView now={NOW} />,
    role: "alert",
    message: "Couldn't load your bills and dates.",
  },
])
