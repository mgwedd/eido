// @vitest-environment happy-dom
import { act } from "react"
import { describe, expect, test } from "vitest"
import MoneyThing from "../components/things/money"
import { TransactionsView } from "../components/transactions-view"
import { saveCachedTransactions } from "../lib/transactions"
import {
  ACCOUNT_CARD,
  ENTITY_PERSONAL,
  ENTITY_PROPERTY,
  groceries,
  lastYear,
  NOW,
  page as sent,
  paidBill,
  rent,
} from "./fixtures/transactions"
import { businesses } from "./fixtures/ledger"
import { answerFetch, cardPage, NETWORK_DOWN } from "./thing-harness"

const page = cardPage()

const bank = (
  answer: (query: Record<string, string>) => unknown = () =>
    sent([groceries, paidBill, rent, lastYear])
) =>
  answerFetch(({ path, query }) =>
    path === "/api/core/entities" ? businesses : answer(query)
  )
const reads = (asked: ReturnType<typeof answerFetch>) =>
  asked
    .filter(({ path }) => path === "/api/core/transactions")
    .map(({ query }) => query)
const rows = () => page.rows("Transactions")
const many = (count: number) =>
  Array.from({ length: count }, (_, id) => ({
    ...groceries,
    id: `t${String(id)}`,
  }))

describe("the money card", () => {
  test("the latest few with their day and signed amount, the rest behind one button", async () => {
    bank(() => sent([rent, ...many(6)], 50))
    await page.show(<TransactionsView size="card" now={NOW} />)
    expect(rows()).toHaveLength(5)
    expect(rows().slice(0, 2)).toEqual([
      "Tenant rent (example.invalid)Oct 1+$2,000.00",
      "Corner Market (example.invalid)Oct 17−$84.12",
    ])
    await page.press("2+ more")
    expect(page.open).toHaveBeenCalledWith("money", {}, { full: true })
  })

  test("a card with room for all of them still opens full size, with its filters", async () => {
    bank(() => sent([rent]))
    await page.show(
      <MoneyThing params={{ entity: "e1", account: "a1" }} size="card" />
    )
    await page.press("All transactions")
    expect(page.open).toHaveBeenCalledWith(
      "money",
      { entity: "e1", account: "a1" },
      { full: true }
    )
  })
})

describe("transactions, full size", () => {
  test("a row adds the account and business, and the bill it paid", async () => {
    bank()
    await page.show(<TransactionsView now={NOW} />)
    expect(rows()).toEqual([
      "Corner Market (example.invalid)Oct 17 · Card · Personal−$84.12",
      "Water utility (example.invalid)Oct 12 · Checking · Property · Lorem ipsum dolor−$62.50",
      "Tenant rent (example.invalid)Oct 1 · Checking · Property+$2,000.00",
      "Insurance premium (example.invalid)Dec 30, 2025 · Checking · Property−$150.00",
    ])
    expect(page.href("Lorem ipsum dolor")).toBe("/?open=bills&obligation=7")
    expect(page.el().querySelectorAll("li a")).toHaveLength(1)
  })

  test("nothing in it moves or changes money", async () => {
    bank()
    await page.show(<MoneyThing params={{}} size="full" />)
    expect(
      [...page.el().querySelectorAll("button")].map(
        (button) => button.getAttribute("aria-label") ?? button.textContent
      )
    ).toEqual(["All", "Personal", "Property", "Account"])
  })

  test("a business and an account filter the list; the account keeps its name while it loads", async () => {
    const asked = bank()
    await page.show(<TransactionsView now={NOW} />)
    await page.press("Property")
    expect(reads(asked)).toEqual([
      { limit: "50" },
      { limit: "50", entity: ENTITY_PROPERTY.id },
    ])
    await page.press("Account")
    const option = [
      ...document.querySelectorAll<HTMLElement>("[role=option]"),
    ].find((el) => el.textContent === "Card")
    act(() => {
      option?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
      option?.click()
    })
    expect(page.get("Account").textContent).toMatch(/^Card/)
    await page.settle()
    expect(reads(asked).at(-1)).toEqual({
      limit: "50",
      entity: ENTITY_PROPERTY.id,
      account: ACCOUNT_CARD.id,
    })
  })

  test("Clear filters brings the whole list back", async () => {
    bank((query) => sent(query["entity"] === undefined ? [rent] : []))
    await page.show(
      <TransactionsView initialEntity={ENTITY_PERSONAL.id} now={NOW} />
    )
    expect(page.text()).toContain("No transactions with these filters.")
    await page.press("Clear filters")
    expect(rows()).toHaveLength(1)
  })

  test("Load more adds the next page and counts it", async () => {
    const asked = bank((query) =>
      query["offset"] === undefined ? sent([groceries], 50) : sent([rent])
    )
    await page.show(<TransactionsView now={NOW} />)
    await page.press("Load more")
    expect(reads(asked).at(-1)).toEqual({ limit: "50", offset: "50" })
    expect(page.text()).toContain("Oct 1 – Oct 17 · 2 transactions")
  })

  test("a next page that cannot be read adds no kept rows a second time", async () => {
    let up = true
    bank((query) =>
      up
        ? sent([groceries], query["offset"] === undefined ? 50 : null)
        : NETWORK_DOWN
    )
    await page.show(<TransactionsView now={NOW} />)
    up = false
    await page.press("Load more")
    expect(rows()).toHaveLength(1)
    expect(page.alert()).toBe("Couldn't load more.")
  })

  test("Retry reads again after an error", async () => {
    let up = false
    bank(() => (up ? sent([rent]) : new Response(null, { status: 500 })))
    await page.show(<TransactionsView now={NOW} />)
    expect(page.alert()).toBe("Couldn't load your transactions.")
    up = true
    await page.press("Retry")
    expect(rows()).toHaveLength(1)
  })
})

describe("with the Mac away", () => {
  test("nothing kept says so", async () => {
    answerFetch(() => NETWORK_DOWN)
    await page.show(<TransactionsView now={NOW} />)
    expect(page.text()).toBe(
      "Offline. No transactions are kept on this device."
    )
  })

  test("the kept rows show with when they were kept, and can be filtered", async () => {
    saveCachedTransactions(sent([groceries, rent], 50), NOW)
    answerFetch(() => NETWORK_DOWN)
    await page.show(<TransactionsView now={NOW} />)
    expect(page.text()).toMatch(
      /Offline\. This is from Oct 18, 2026, 12:00\sPM\./
    )
    expect(rows()).toHaveLength(2)
    // The rest is on the Mac.
    expect(page.find("Load more")).toHaveLength(0)
    await page.press("Property")
    expect(rows()).toEqual([
      "Tenant rent (example.invalid)Oct 1 · Checking · Property+$2,000.00",
    ])
  })

  test("the live list comes back with the owner", async () => {
    saveCachedTransactions(sent([groceries]), NOW)
    let up = false
    answerFetch(({ path }) =>
      !up
        ? NETWORK_DOWN
        : path === "/api/core/entities"
          ? businesses
          : sent([rent])
    )
    await page.show(<TransactionsView now={NOW} />)
    up = true
    await page.comeBack()
    expect(page.text()).not.toContain("Offline")
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toContain("Tenant rent")
  })
})
