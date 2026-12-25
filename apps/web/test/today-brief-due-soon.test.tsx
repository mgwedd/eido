// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { CoreApiBrief } from "@eido/schemas"
import { DueSoonSection } from "../components/due-soon-card"
import { MorningBriefSection } from "../components/morning-brief-card"
import { TodayView } from "../components/needs-you"
import type { DueSoonEntry } from "../lib/today-due-soon"
import { buttonOf, linksOf, sectionOf } from "./sections"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

const NOW = new Date(2026, 9, 18, 12) // Oct 18, 2026

function toUrlString(url: RequestInfo | URL): string {
  if (typeof url === "string") return url
  if (url instanceof URL) return url.href
  return url.url
}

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

const sampleBrief: CoreApiBrief = {
  id: "brief-1",
  date: "2026-10-18",
  generatedAt: "2026-10-18T07:02:00.000Z",
  windowStart: "2026-10-17T07:00:00.000Z",
  windowEnd: "2026-10-18T07:00:00.000Z",
  lines: [
    {
      kind: "due",
      text: "Electric bill of $84.20 due tomorrow.",
      ledger: { type: "obligation", id: "obl-1" },
      source: {
        documentId: "1".repeat(64),
        span: { start: 10, end: 40 },
      },
    },
    {
      kind: "changed",
      text: "Lease renewal received from landlord.",
      ledger: { type: "obligation", id: "obl-2" },
      source: {
        documentId: "2".repeat(64),
        span: { start: 5, end: 25 },
      },
    },
  ],
  coverage: {
    messagesRead: 212,
    messagesTotal: 212,
    documentsRead: 5,
    documentsTotal: 6,
    windowStart: "2026-10-17T07:00:00.000Z",
    windowEnd: "2026-10-18T07:00:00.000Z",
    skipped: 0,
  },
  coverageLine:
    "Read 212 new messages and 5 of 6 documents since yesterday. Proton Mail not read: Bridge paused.",
}

const sampleEntities: Array<DueSoonEntry["entity"]> = [
  { id: "e-pers", name: "Personal", kind: "personal", tag: "personal" },
  { id: "e-rent", name: "Rental", kind: "property", tag: "rental" },
]

const sampleDueEntries: DueSoonEntry[] = [
  {
    id: 1,
    action: "Pay electric bill",
    party: "City Power",
    dueAt: "2026-10-15", // overdue by 3 days
    direction: "owed",
    entity: sampleEntities[0]!,
    source: {
      documentId: "3".repeat(64),
      span: { start: 100, end: 150 },
    },
  },
  {
    id: 2,
    action: "Follow up on deposit",
    party: "Tenant",
    dueAt: "2026-10-20", // in 2 days
    direction: "waiting",
    entity: sampleEntities[1]!,
    source: {
      documentId: "4".repeat(64),
      span: { start: 200, end: 250 },
    },
  },
  {
    id: 3,
    action: "Send invoice draft",
    party: "Studio Client",
    dueAt: "2026-10-25", // in 7 days
    direction: "owed",
    entity: sampleEntities[0]!,
    source: {
      documentId: "5".repeat(64),
      span: { start: 300, end: 350 },
    },
  },
]

test("MorningBriefSection renders its lines with citations and the coverage line", () => {
  act(() => {
    root.render(
      <MorningBriefSection
        state={{ status: "ready", brief: sampleBrief }}
        now={NOW}
        onRetry={() => undefined}
      />
    )
  })

  expect(container.textContent).toContain(
    "Electric bill of $84.20 due tomorrow."
  )
  expect(container.textContent).toContain(
    "Lease renewal received from landlord."
  )
  expect(container.textContent).toContain(sampleBrief.coverageLine)

  // Citations are links to the source document span
  const citationLinks = container.querySelectorAll("a[href^='/?open=document']")
  expect(citationLinks.length).toBe(2)
  expect(citationLinks[0]?.getAttribute("href")).toBe(
    `/?open=document&id=${"1".repeat(64)}&start=10&end=40`
  )
})

test("MorningBriefSection does not render a line lacking a source link", () => {
  const briefWithBadLine: CoreApiBrief = {
    ...sampleBrief,
    lines: [
      sampleBrief.lines[0]!,
      {
        kind: "due",
        text: "Buggy line without source link.",
        ledger: { type: "obligation", id: "obl-bad" },
        // @ts-expect-error testing missing source
        source: null,
      },
    ],
  }

  act(() => {
    root.render(
      <MorningBriefSection
        state={{ status: "ready", brief: briefWithBadLine }}
        now={NOW}
        onRetry={() => undefined}
      />
    )
  })

  expect(container.textContent).toContain(
    "Electric bill of $84.20 due tomorrow."
  )
  expect(container.textContent).not.toContain("Buggy line without source link.")
})

test("MorningBriefSection renders empty state when no brief exists", () => {
  act(() => {
    root.render(
      <MorningBriefSection
        state={{ status: "empty" }}
        now={NOW}
        onRetry={() => undefined}
      />
    )
  })

  expect(container.textContent).toContain("No brief yet.")
})

test("MorningBriefSection renders earlier day header when brief is from a prior date", () => {
  const earlierBrief: CoreApiBrief = {
    ...sampleBrief,
    date: "2026-10-17",
  }

  act(() => {
    root.render(
      <MorningBriefSection
        state={{ status: "ready", brief: earlierBrief }}
        now={NOW}
        onRetry={() => undefined}
      />
    )
  })

  expect(container.querySelector("h3")?.parentElement?.textContent).toContain(
    "Oct 17"
  )
})

test("each bill has who and which business it is for, when it is due, and its source", () => {
  act(() => {
    root.render(
      <DueSoonSection
        state={{
          status: "ready",
          entries: sampleDueEntries,
          entities: sampleEntities,
        }}
        now={NOW}
        activeEntity="all"
        onSelectEntity={() => undefined}
        onRetry={() => undefined}
      />
    )
  })
  const rows = [...container.querySelectorAll("li")]
  expect(rows.map((row) => row.textContent)).toEqual([
    "Pay electric billCity Power, Personal3 d overdue",
    "Follow up on depositTenant, Rental, waiting on themOct 20",
    "Send invoice draftStudio Client, PersonalOct 25",
  ])
  expect(linksOf(rows[0])).toEqual([
    ["Pay electric bill", "/?open=bills&obligation=1"],
    ["", `/?open=document&id=${"3".repeat(64)}&start=100&end=150`],
  ])
  expect(rows[0]?.querySelectorAll("a")[1]?.getAttribute("aria-label")).toBe(
    "View source for Pay electric bill"
  )
  expect(linksOf(container)[0]).toEqual([
    "Bills and dates",
    "/?open=bills&status=open",
  ])
})

test("the filter names the business that is on and what it leaves empty", () => {
  const onSelect = vi.fn()
  const show = (entity: string) =>
    act(() => {
      root.render(
        <DueSoonSection
          state={{
            status: "ready",
            entries: [sampleDueEntries[0]!], // only Personal
            entities: sampleEntities,
          }}
          now={NOW}
          activeEntity={entity}
          onSelectEntity={onSelect}
          onRetry={() => undefined}
        />
      )
    })
  const pressed = () =>
    [...container.querySelectorAll("button[aria-pressed=true]")].map(
      (button) => button.textContent
    )

  show("all")
  expect(pressed()).toEqual(["All"])
  act(() => buttonOf(container, "Rental")?.click())
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("e-rent")
  // Pressing the one that is on does not turn every filter off.
  act(() => buttonOf(container, "All")?.click())
  expect(onSelect).toHaveBeenCalledTimes(1)

  show("e-rent")
  expect(pressed()).toEqual(["Rental"])
  expect(container.textContent).toContain(
    "Nothing due in the next 90 days for Rental."
  )
  expect(container.querySelectorAll("li")).toHaveLength(0)

  // A business that is gone since it was picked shows everything, as the filter says.
  show("e-gone")
  expect(pressed()).toEqual(["All"])
  expect(container.querySelectorAll("li")).toHaveLength(1)
})

test("TodayView integrates Needs you, Morning brief and Due soon sections", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) => {
      const urlStr = toUrlString(url)
      if (urlStr.includes("/api/gate/approvals")) {
        return Promise.resolve(Response.json({ intents: [] }))
      }
      if (urlStr.includes("/api/core/brief/latest")) {
        return Promise.resolve(Response.json(sampleBrief))
      }
      if (urlStr.includes("/api/core/today/due-soon")) {
        return Promise.resolve(
          Response.json({
            timezone: "America/New_York",
            fromDate: "2026-10-18",
            throughDate: "2027-01-16",
            entries: sampleDueEntries,
            nextOffset: null,
          })
        )
      }
      if (urlStr.includes("/api/core/entities")) {
        return Promise.resolve(Response.json({ entities: sampleEntities }))
      }
      return Promise.resolve(new Response(null, { status: 404 }))
    })
  )

  await act(async () => {
    root.render(<TodayView />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  // All three sections are present
  for (const title of ["Needs you", "Morning brief", "Due soon"])
    expect(sectionOf(container, title)).not.toBeNull()

  // Content from brief and due-soon is rendered
  expect(container.textContent).toContain(
    "Electric bill of $84.20 due tomorrow."
  )
  expect(container.textContent).toContain("Pay electric bill")
})

test("the list says how many rows it leaves out and links to them", () => {
  const card = (count: number, activeEntity: string) => {
    act(() => {
      root.render(
        <DueSoonSection
          state={{
            status: "ready",
            entities: sampleEntities,
            entries: Array.from({ length: count }, (_, i) => ({
              ...sampleDueEntries[0]!,
              id: i + 1,
              dueAt: `2026-11-${String(i + 10)}`,
            })),
          }}
          now={NOW}
          activeEntity={activeEntity}
          onSelectEntity={() => undefined}
          onRetry={() => undefined}
        />
      )
    })
    return [...container.querySelectorAll("a")]
      .filter((a) => a.textContent.endsWith("more"))
      .map((a) => `${a.textContent} ${a.getAttribute("href") ?? ""}`)
  }
  expect(card(9, "all")).toEqual(["4 more /?open=bills&status=open"])
  expect(card(6, "e-pers")).toEqual([
    "1 more /?open=bills&entity=e-pers&status=open",
  ])
  expect(card(5, "all")).toEqual([])
})
