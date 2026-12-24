// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest"
import { BillsCard } from "../components/bills-card"
import BillsThing from "../components/things/bills"
import { bill, businesses, DOC, NOW, reply } from "./fixtures/ledger"
import type { Obligation } from "./fixtures/ledger"
import { looksPaidPayment } from "./fixtures/looks-paid"
import { describeStates } from "./render-states"
import {
  answerFetch,
  cardPage,
  NETWORK_DOWN,
  refusal,
  type Asked,
} from "./thing-harness"

const page = cardPage()

/** Core's ledger: lists by status and id, and changes that answer as core does. */
function ledger(
  rows: () => readonly Obligation[],
  change: (asked: Asked) => unknown = ({ path }) => {
    const [, , , , id, name] = path.split("/")
    return { id: Number(id), status: name === "reopen" ? "open" : "done" }
  }
) {
  return answerFetch((asked) => {
    if (asked.method === "POST") return change(asked)
    if (asked.path === "/api/core/entities") return businesses
    const { status, id } = asked.query
    return {
      obligations: rows().filter(
        (row) =>
          (status === undefined || row.status === status) &&
          (id === undefined || String(row.id) === id)
      ),
      nextOffset: null,
    }
  })
}
const line = () =>
  page.el().querySelector("[role=img]")?.getAttribute("aria-label")
const marks = () =>
  [...page.el().querySelectorAll("li [data-mark]")].map((dot) =>
    dot.getAttribute("data-mark")
  )

describe("the bills card", () => {
  test("shows the next few with their dates and amounts, and the rest behind one button", async () => {
    const asked = ledger(() => [
      bill(1, { action: "Slip fee" }),
      bill(2, { action: "Old invoice", dueAt: "2026-10-20" }),
      bill(3, {
        action: "Renew the permit",
        party: null,
        dueAt: null,
        amount: undefined,
      }),
      bill(4, { dueAt: "2026-10-30" }),
      bill(5, { dueAt: "2026-11-30" }),
      reply(6),
    ])
    await page.show(<BillsCard now={NOW} />)
    expect(page.rows("Next bills and dates")).toEqual([
      "Old invoiceHarbor Marina, 2 days overdue$412.80Paid",
      "Slip feeHarbor Marina, Oct 26 · in 4 days$412.80Paid",
      "Bill 4Harbor Marina, Oct 30 · in 8 days$412.80Paid",
      "Bill 5Harbor Marina, Nov 30$412.80Paid",
    ])
    expect(marks()).toEqual(["stopped", "waits", "waits", "waits"])
    expect(line()).toBe(
      "Late: Old invoice. Mon: Slip fee. Oct 30: Bill 4. Nov 30: Bill 5."
    )
    expect(page.href("Slip fee")).toBe("/?open=bills&obligation=1")

    await page.press("1 more")
    expect(page.open).toHaveBeenCalledWith(
      "bills",
      { status: "open" },
      { full: true }
    )
    expect(asked.map(({ query }) => query)).toContainEqual({
      status: "open",
      limit: "200",
    })
  })

  test("a business in the address limits every read, and goes along to full size", async () => {
    const asked = ledger(() => [bill(1)])
    await page.show(<BillsCard entity="b1" now={NOW} />)
    expect(asked.map(({ query }) => query["entity"])).toEqual(["b1", "b1"])
    await page.press("All bills and dates")
    expect(page.open).toHaveBeenCalledWith(
      "bills",
      { status: "open", entity: "b1" },
      { full: true }
    )
  })

  test("Paid closes a bill where it stands, and Undo opens it again", async () => {
    const asked = ledger(() => [bill(1, { action: "Slip fee" })])
    await page.show(<BillsCard now={NOW} />)
    await page.press("Paid: Slip fee")
    expect(asked.at(-1)).toMatchObject({
      method: "POST",
      path: "/api/core/obligations/1/done",
      body: {},
    })
    expect(page.rows("Next bills and dates")).toEqual([
      "Slip feeHarbor Marina, Paid$412.80Undo",
    ])
    expect(marks()).toEqual(["so"])
    expect(line()).toBe("Mon: Slip fee, paid.")

    await page.press("Undo: Slip fee")
    expect(asked.at(-1)?.path).toBe("/api/core/obligations/1/reopen")
    expect(marks()).toEqual(["waits"])
    expect(page.find("Paid: Slip fee")).toHaveLength(1)
  })

  test("a date with nothing to pay is done, not paid", async () => {
    ledger(() => [bill(1, { action: "Renew the permit", amount: undefined })])
    await page.show(<BillsCard now={NOW} />)
    await page.press("Done: Renew the permit")
    expect(page.rows("Next bills and dates")).toEqual([
      "Renew the permitHarbor Marina, DoneUndo",
    ])
  })

  test("a change that fails says why and leaves the bill open; a second press while it runs sends nothing", async () => {
    let finish: (answer: unknown) => void = () => undefined
    const asked = ledger(
      () => [bill(1, { action: "Slip fee" })],
      () => new Promise((resolve) => (finish = resolve))
    )
    await page.show(<BillsCard now={NOW} />)
    await page.press("Paid: Slip fee")
    await page.press("Paid: Slip fee")
    expect(asked.filter(({ method }) => method === "POST")).toHaveLength(1)
    finish(refusal("invalid_transition", 409))
    await page.settle()
    expect(page.alert()).toBe(
      "This bill was changed somewhere else. Open it again."
    )
    expect(marks()).toEqual(["waits"])
  })

  test("the line also has what is already paid and still to come", async () => {
    ledger(() => [
      bill(1, { action: "Slip fee" }),
      bill(2, { action: "Fuel", status: "done", dueAt: "2026-10-23" }),
      bill(3, { action: "Last month", status: "done", dueAt: "2026-09-23" }),
    ])
    await page.show(<BillsCard now={NOW} />)
    expect(line()).toBe("Fri: Fuel, paid. Mon: Slip fee.")
    expect(page.rows("Next bills and dates")).toHaveLength(1)
  })

  test("more than three bills in one place are counted", async () => {
    ledger(() => [1, 2, 3, 4, 5].map((id) => bill(id)))
    await page.show(<BillsCard now={NOW} />)
    const image = page.el().querySelector("[role=img]")
    expect(image?.querySelectorAll("[data-mark]")).toHaveLength(3)
    expect(image?.textContent).toBe("+2Mon")
  })

  test("a payment the bank shows is a hint: Not paid drops it, and can be taken back", async () => {
    const asked = ledger(() => [
      bill(1, { action: "Slip fee", looksPaid: looksPaidPayment }),
    ])
    await page.show(<BillsCard now={NOW} />)
    const hint = "Looks paid: $186.00 to RIVERSIDE ELEC BILLPAY on Oct 21"
    expect(page.text()).toContain(hint)
    // The row has its own Paid, so the hint offers no second one.
    expect(page.find("Mark as paid")).toHaveLength(0)
    await page.press("Not paid")
    expect(page.text()).not.toContain(hint)
    await page.press("Undo")
    expect(page.text()).toContain(hint)
    await page.press("Paid: Slip fee")
    expect(page.text()).not.toContain(hint)
    expect(asked.filter(({ method }) => method === "POST")).toHaveLength(1)
  })

  test("is read again when the owner comes back, and a failed read keeps what is there", async () => {
    let rows: readonly Obligation[] = [bill(1)]
    let up = true
    const asked = answerFetch(({ query }) =>
      up
        ? {
            obligations: query["status"] === "open" ? rows : [],
            nextOffset: null,
          }
        : NETWORK_DOWN
    )
    await page.show(<BillsCard now={NOW} />)
    rows = [bill(1), bill(2)]
    await page.comeBack()
    expect(page.rows("Next bills and dates")).toHaveLength(2)
    up = false
    await page.comeBack()
    expect(page.rows("Next bills and dates")).toHaveLength(2)
    expect(page.alert()).toBeNull()
    expect(asked.length).toBe(6)
  })

  test("a failed read of what is paid still shows what is to be paid", async () => {
    answerFetch(({ query }) =>
      query["status"] === "open"
        ? { obligations: [bill(1)], nextOffset: null }
        : NETWORK_DOWN
    )
    await page.show(<BillsCard now={NOW} />)
    expect(page.rows("Next bills and dates")).toHaveLength(1)
  })

  test("Retry reads again after a failure", async () => {
    let up = false
    answerFetch(() =>
      up ? { obligations: [bill(1)], nextOffset: null } : NETWORK_DOWN
    )
    await page.show(<BillsCard now={NOW} />)
    expect(page.alert()).toBe("Couldn't load your bills.")
    up = true
    await page.press("Retry")
    expect(page.rows("Next bills and dates")).toHaveLength(1)
  })

  test("an ended session goes to unlock and comes back here", async () => {
    const replace = vi
      .spyOn(window.location, "replace")
      .mockImplementation(() => undefined)
    answerFetch(() => refusal("unauthenticated", 401))
    await page.show(<BillsCard now={NOW} />)
    expect(replace).toHaveBeenCalledWith(
      expect.stringMatching(/^\/unlock\?next=.*&expired=1$/)
    )
    replace.mockRestore()
  })
})

describe("one bill, opened from a row or an address", () => {
  test("takes the title, with its facts, its source and Paid", async () => {
    const asked = ledger(() => [bill(7, { action: "Slip fee" })])
    await page.show(<BillsThing params={{ obligation: "7" }} size="card" />)
    expect(asked[0]?.query).toEqual({ id: "7" })
    expect(page.title()).toBe("Slip fee")
    const facts = [...page.el().querySelectorAll("dt, dd")].map(
      (el) => el.textContent
    )
    expect(facts.filter((_, index) => index !== 3)).toEqual([
      "Amount",
      "$412.80",
      "Due",
      "Who",
      "Harbor Marina",
      "Business",
      "Property",
      "From",
      "Slip statement",
    ])
    expect(page.href("Slip statement")).toBe(
      `/?open=document&id=${DOC}&start=10&end=50`
    )
    await page.press("Paid: Slip fee")
    expect(asked.at(-1)?.path).toBe("/api/core/obligations/7/done")
    expect(page.find("Undo: Slip fee")).toHaveLength(1)

    await page.press("All bills and dates")
    expect(page.open).toHaveBeenCalledWith("bills", undefined, { full: false })
  })

  test.each(["99", "abc"])(
    "%s, which core does not have, says so",
    async (id) => {
      ledger(() => [bill(7)])
      await page.show(<BillsThing params={{ obligation: id }} size="card" />)
      expect(page.el().querySelector("[role=status]")?.textContent).toBe(
        "This bill is gone."
      )
      expect(page.title()).toBeNull()
    }
  )

  test("a dismissed one has nothing to press, and a failed read offers Retry", async () => {
    ledger(() => [
      bill(7, { status: "dismissed", party: null, amount: undefined }),
    ])
    await page.show(<BillsThing params={{ obligation: "7" }} size="card" />)
    expect(page.text()).toContain("Dismissed")
    expect(page.el().querySelectorAll("button")).toHaveLength(1)

    answerFetch(() => NETWORK_DOWN)
    await page.show(<BillsThing params={{ obligation: "8" }} size="card" />)
    expect(page.alert()).toBe("Couldn't load this bill.")
  })

  test("full size keeps it above the list, once", async () => {
    ledger(() => [bill(7, { action: "Slip fee" }), bill(8)])
    await page.show(<BillsThing params={{ obligation: "7" }} size="full" />)
    expect(page.el().querySelector("h3")?.textContent).toBe("Slip fee")
    expect(page.rows("Bills and dates")).toHaveLength(1)
    expect(page.title()).toBeNull()
  })

  test("the card itself without one", async () => {
    ledger(() => [])
    await page.show(<BillsThing params={{}} size="card" />)
    expect(page.text()).toContain("No open bills or dates.")
  })
})

const core = (answer: () => unknown) => {
  answerFetch(answer)
  return <BillsCard now={NOW} />
}
const settled = async () => {
  await page.settle()
  await page.settle()
}
describeStates("bills card states", [
  {
    state: "loading",
    render: () => <BillsCard now={NOW} />,
    role: "status",
    message: "Loading bills…",
  },
  {
    state: "empty",
    render: () => core(() => ({ obligations: [], nextOffset: null })),
    settle: settled,
    role: "status",
    message: "No open bills or dates.",
  },
  {
    state: "core unreachable",
    fetch: { kind: "network-failure" },
    render: () => <BillsCard now={NOW} />,
    role: "alert",
    message: "Couldn't load your bills.",
  },
])
