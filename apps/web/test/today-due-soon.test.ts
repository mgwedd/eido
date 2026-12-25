import { afterEach, describe, expect, test, vi } from "vitest"
import { notPaidKey } from "../lib/looks-paid"
import {
  documentSpanUrl,
  filterDueSoon,
  formatDueText,
  limitDueSoon,
  loadDuePage,
  moreDueText,
  nextBill,
  obligationStatusChip,
  openLedgerUrl,
  ownerDay,
  sortDueSoon,
  type DueSoonEntry,
} from "../lib/today-due-soon"

const NOW = new Date(2026, 9, 31, 12) // Oct 31, 2026

function makeEntry(
  id: number,
  dueAt: string,
  entityId: string,
  direction: "owed" | "waiting" | null = null
): DueSoonEntry {
  return {
    id,
    dueAt,
    action: `Action ${id}`,
    party: `Party ${id}`,
    direction,
    entity: {
      id: entityId,
      name: entityId === "e1" ? "Personal" : "Rental",
      kind: "personal",
      tag: entityId,
    },
    source: {
      documentId: "a".repeat(64),
      span: { start: 10, end: 50 },
    },
  }
}

describe("formatDueText", () => {
  test("overdue dates show days overdue in red (long and short forms)", () => {
    // Oct 28 is 3 days before Oct 31
    const long3 = formatDueText("2026-10-28", NOW, "long")
    expect(long3.text).toBe("3 days overdue")
    expect(long3.isOverdue).toBe(true)

    const short3 = formatDueText("2026-10-28", NOW, "short")
    expect(short3.text).toBe("3 d overdue")
    expect(short3.isOverdue).toBe(true)

    // Oct 30 is 1 day overdue
    const long1 = formatDueText("2026-10-30", NOW, "long")
    expect(long1.text).toBe("1 day overdue")
    expect(long1.isOverdue).toBe(true)

    const short1 = formatDueText("2026-10-30", NOW, "short")
    expect(short1.text).toBe("1 d overdue")
    expect(short1.isOverdue).toBe(true)
  })

  test("today and tomorrow are named, in both forms", () => {
    for (const form of ["long", "short"] as const) {
      expect(formatDueText("2026-10-31", NOW, form)).toEqual({
        text: "Today",
        isOverdue: false,
      })
      expect(formatDueText("2026-11-01", NOW, form)).toEqual({
        text: "Tomorrow",
        isOverdue: false,
      })
    }
    expect(formatDueText("2026-11-02", NOW, "long").text).toBe(
      "Nov 2 · in 2 days"
    )
  })

  test("dates within 30 days show Mon D · in N days (desktop) and Mon D (phone)", () => {
    // Nov 3 is in 3 days
    const day3Long = formatDueText("2026-11-03", NOW, "long")
    expect(day3Long.text).toBe("Nov 3 · in 3 days")
    expect(day3Long.isOverdue).toBe(false)

    const day3Short = formatDueText("2026-11-03", NOW, "short")
    expect(day3Short.text).toBe("Nov 3")
    expect(day3Short.isOverdue).toBe(false)
  })

  test("dates beyond 30 days show date alone, adding year only when different", () => {
    // Dec 15 is > 30 days, same year (2026)
    const sameYear = formatDueText("2026-12-15", NOW, "long")
    expect(sameYear.text).toBe("Dec 15")
    expect(sameYear.isOverdue).toBe(false)

    const sameYearShort = formatDueText("2026-12-15", NOW, "short")
    expect(sameYearShort.text).toBe("Dec 15")

    // Jan 15, 2027 is > 30 days, different year
    const diffYear = formatDueText("2027-01-15", NOW, "long")
    expect(diffYear.text).toBe("Jan 15, 2027")
    expect(diffYear.isOverdue).toBe(false)

    const diffYearShort = formatDueText("2027-01-15", NOW, "short")
    expect(diffYearShort.text).toBe("Jan 15, 2027")
  })
})

describe("obligationStatusChip", () => {
  test("open obligation with pending draft intent shows Draft ready", () => {
    expect(
      obligationStatusChip({
        status: "open",
        hasPendingDraft: true,
      })
    ).toEqual({ label: "Draft ready", variant: "draft-ready" })
  })

  test("open obligation with direction waiting shows Waiting on them", () => {
    expect(
      obligationStatusChip({
        status: "open",
        direction: "waiting",
      })
    ).toEqual({ label: "Waiting on them", variant: "tracking" })
  })

  test("open obligation with owed or null direction shows Open", () => {
    expect(
      obligationStatusChip({
        status: "open",
        direction: "owed",
      })
    ).toEqual({ label: "Open", variant: "open" })

    expect(
      obligationStatusChip({
        status: "open",
        direction: null,
      })
    ).toEqual({ label: "Open", variant: "open" })
  })

  test("Draft ready takes precedence over Tracking", () => {
    expect(
      obligationStatusChip({
        status: "open",
        direction: "waiting",
        hasPendingDraft: true,
      })
    ).toEqual({ label: "Draft ready", variant: "draft-ready" })
  })

  test("done and dismissed render as neutral", () => {
    expect(obligationStatusChip({ status: "done" })).toEqual({
      label: "Done",
      variant: "neutral",
    })
    expect(obligationStatusChip({ status: "dismissed" })).toEqual({
      label: "Dismissed",
      variant: "neutral",
    })
  })

  test("unexpected status renders with raw text", () => {
    expect(obligationStatusChip({ status: "escalated" })).toEqual({
      label: "escalated",
      variant: "neutral",
    })
  })
})

describe("filterDueSoon", () => {
  const entries = [
    makeEntry(1, "2026-11-01", "e1"),
    makeEntry(2, "2026-11-02", "e2"),
    makeEntry(3, "2026-11-03", "e1"),
  ]

  test("all returns all entries", () => {
    expect(filterDueSoon(entries, "all")).toHaveLength(3)
    expect(filterDueSoon(entries, "")).toHaveLength(3)
  })

  test("filters by entity id", () => {
    const e1Only = filterDueSoon(entries, "e1")
    expect(e1Only).toHaveLength(2)
    expect(e1Only.map((e) => e.id)).toEqual([1, 3])

    const e2Only = filterDueSoon(entries, "e2")
    expect(e2Only).toHaveLength(1)
    expect(e2Only[0]?.id).toBe(2)
  })
})

describe("sortDueSoon", () => {
  test("sorts by dueAt ascending (overdue first), then by id", () => {
    const entries = [
      makeEntry(3, "2026-11-05", "e1"),
      makeEntry(1, "2026-10-25", "e1"), // overdue
      makeEntry(2, "2026-11-01", "e1"),
      makeEntry(4, "2026-10-25", "e1"), // overdue same day, higher id
    ]
    const sorted = sortDueSoon(entries)
    expect(sorted.map((e) => e.id)).toEqual([1, 4, 2, 3])
  })
})

describe("limitDueSoon", () => {
  test("limits to count", () => {
    const entries = [1, 2, 3, 4, 5, 6].map((i) =>
      makeEntry(i, `2026-11-0${i}`, "e1")
    )
    const earlier = new Date(2026, 9, 20)
    expect(limitDueSoon(entries, 5, earlier).map((e) => e.id)).toEqual([
      1, 2, 3, 4, 5,
    ])
    expect(limitDueSoon(entries, 3, earlier).map((e) => e.id)).toEqual([
      1, 2, 3,
    ])
  })

  test("keeps what is due today and tomorrow behind older overdue rows", () => {
    const entries = [1, 2, 3, 4, 5, 6, 7].map((i) =>
      makeEntry(i, `2026-11-0${i}`, "e1")
    )
    expect(
      limitDueSoon(entries, 3, new Date(2026, 10, 5, 23)).map((e) => e.id)
    ).toEqual([1, 2, 3, 5, 6])
  })
})

test("moreDueText counts the rows left out, and says when core had more", () => {
  expect(moreDueText(6, false)).toBe("6 more")
  expect(moreDueText(195, true)).toBe("195+ more")
})

describe("ownerDay", () => {
  test("is the calendar date core counted from", () => {
    expect(
      ownerDay({ timezone: "America/Denver", fromDate: "2026-12-23" })
    ).toEqual({ date: new Date(2026, 11, 23), timeZone: "America/Denver" })
  })

  test("is unknown without a time zone in the profile, where core counts in UTC", () => {
    expect(
      ownerDay({ timezone: "Etc/UTC", fromDate: "2026-12-24" })
    ).toBeUndefined()
  })
})

describe("nextBill", () => {
  const paid = {
    amountCents: 1200,
    currency: "USD",
    payee: "LOREM IPSUM",
    paidOn: "2026-10-20",
  }

  test("is the soonest, whatever order core sent", () => {
    expect(
      nextBill(
        [makeEntry(1, "2026-11-05", "e1"), makeEntry(2, "2026-11-02", "e2")],
        []
      )?.id
    ).toBe(2)
  })

  test("is never something the owner waits for", () => {
    expect(
      nextBill(
        [
          makeEntry(1, "2026-11-01", "e1", "waiting"),
          makeEntry(2, "2026-11-02", "e1", "owed"),
        ],
        []
      )?.id
    ).toBe(2)
  })

  test("passes over one that looks paid, until the owner says it is not", () => {
    const first = { ...makeEntry(1, "2026-11-01", "e1"), looksPaid: paid }
    const second = makeEntry(2, "2026-11-02", "e1")
    expect(nextBill([first, second], [])?.id).toBe(2)
    expect(nextBill([first, second], [notPaidKey(1, paid)])?.id).toBe(1)
    expect(nextBill([first], [])).toBeUndefined()
  })
})

test("a source opens the document at its passage, and the rest opens the open bills", () => {
  expect(documentSpanUrl("d-1", { start: 10, end: 50 })).toBe(
    "/?open=document&id=d-1&start=10&end=50"
  )
  expect(openLedgerUrl("all")).toBe("/?open=bills&status=open")
  expect(openLedgerUrl("e 1")).toBe("/?open=bills&entity=e+1&status=open")
})

describe("loadDuePage", () => {
  afterEach(() => vi.unstubAllGlobals())
  const page = {
    timezone: "America/Denver",
    fromDate: "2026-10-31",
    throughDate: "2027-01-29",
    entries: [
      makeEntry(1, "2026-11-01", "e1"),
      makeEntry(2, "2026-11-02", "e2"),
    ],
    nextOffset: 200,
  }
  const load = (due: () => Response, entities: () => Response) => {
    vi.stubGlobal("window", { location: { origin: "https://web.invalid" } })
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(url.includes("/due-soon") ? due() : entities())
      )
    )
    return loadDuePage(new AbortController().signal)
  }
  const listed = {
    id: "e1",
    name: "Personal",
    kind: "personal",
    tag: "personal",
  }

  test("adds the businesses a bill names to those core lists", async () => {
    const result = await load(
      () => Response.json(page),
      () => Response.json({ entities: [listed] })
    )
    expect(result).toMatchObject({
      status: "ready",
      truncated: true,
      today: { timeZone: "America/Denver" },
    })
    expect(
      result.status === "ready" && result.entities.map(({ name }) => name)
    ).toEqual(["Personal", "Rental"])
  })

  test("still shows the bills when the businesses cannot be read", async () => {
    const result = await load(
      () => Response.json({ ...page, nextOffset: null }),
      () => new Response(null, { status: 503 })
    )
    expect(result).toMatchObject({ status: "ready", truncated: false })
  })

  test.each([
    [503, 200, "error"],
    [401, 200, "unauthenticated"],
    [200, 401, "unauthenticated"],
  ])("bills %i, businesses %i: %s", async (due, entities, status) => {
    const reply = (code: number, body: unknown) => () =>
      code === 200 ? Response.json(body) : new Response(null, { status: code })
    expect(
      await load(reply(due, page), reply(entities, { entities: [] }))
    ).toEqual({ status })
  })
})
