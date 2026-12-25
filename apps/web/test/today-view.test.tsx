// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { accessRules, accessView } from "./fixtures/access"
import { TodayView } from "../components/needs-you"
import { storeRegistration } from "./push-device"
import { eventsReply } from "./fixtures/today-events"
import {
  briefWith,
  confirmCardResponse,
  pendingIntents,
} from "./fixtures/today"

const push = vi.fn()
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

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
  push.mockClear()
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function render() {
  await act(async () => {
    root.render(<TodayView />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

test("lists pending intents from the gate, oldest first, and counts them in the header", async () => {
  const fetchMock = vi.fn<typeof fetch>((url) => {
    const urlStr = toUrlString(url)
    if (urlStr.includes("/api/gate/approvals")) {
      return Promise.resolve(Response.json({ intents: pendingIntents }))
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  })
  vi.stubGlobal("fetch", fetchMock)
  await render()
  expect(fetchMock.mock.calls.map(([url]) => toUrlString(url))).toContain(
    "/api/gate/approvals"
  )
  const rows = [
    ...container.querySelectorAll('[aria-labelledby="needs-you-heading"] li'),
  ].map((li) => li.textContent)
  expect(rows[0]).toContain("Calendar · Send invitation")
  expect(rows[1]).toContain("Email · Send")
  expect(
    container.querySelector("h1")?.nextElementSibling?.textContent
  ).toContain("2 items need you")
})

test("counts what waits beyond the gate's list, and says once that new defaults wait", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) => {
      const path = toUrlString(url)
      if (path === "/api/gate/access")
        return Promise.resolve(
          Response.json(
            accessView({
              rules: accessRules({ dial: 0, groups: [], lines: [] }),
              chosen: false,
              review: true,
              stopped: ["replies"],
            })
          )
        )
      return Promise.resolve(
        path.includes("/api/gate/approvals")
          ? Response.json({ intents: pendingIntents.slice(0, 1), total: 640 })
          : new Response(null, { status: 404 })
      )
    })
  )
  await render()
  expect(container.textContent).toContain("Needs you · 640")
  expect(container.textContent).toContain("639 more in the Queue")
  expect(container.textContent).toContain(
    "Claude can’t see who is owed a reply until you let it."
  )
})

test("says how many more wait when the card does not show them all", async () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...pendingIntents[0],
      id: `i-${String(i)}`,
    }))
  let intents = many(7)
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) =>
      Promise.resolve(
        toUrlString(url).includes("/api/gate/approvals")
          ? Response.json({ intents })
          : new Response(null, { status: 404 })
      )
    )
  )
  const card = () =>
    container.querySelector('[aria-labelledby="needs-you-heading"]')
  const more = () => card()?.querySelector('a[href="/queue"]')?.textContent
  await render()
  expect(card()?.querySelectorAll("li")).toHaveLength(5)
  expect(more()).toBe("2 more in the Queue")
  act(() => root.unmount())
  root = createRoot(container)
  intents = many(5)
  await render()
  expect(more()).toBeUndefined()
})

test("changes that did not go through are one row to the Did not run section, counted once", async () => {
  const at = new Date(Date.now() - 60_000).toISOString()
  const items = [
    {
      id: "w-1",
      kind: "things.add_todo",
      party: "claude",
      outcome: "failed",
      code: "x",
      at,
    },
    {
      id: "w-2",
      kind: "email.send",
      party: "eido",
      outcome: "refused",
      code: "x",
      at,
    },
  ]
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) => {
      const urlStr = toUrlString(url)
      if (urlStr.includes("/api/gate/approvals"))
        return Promise.resolve(Response.json({ intents: [] }))
      return Promise.resolve(
        urlStr.includes("/executions/not-run")
          ? Response.json({ items })
          : new Response(null, { status: 404 })
      )
    })
  )
  await render()
  const links = container.querySelectorAll(
    '[aria-labelledby="needs-you-heading"] li a'
  )
  expect(links).toHaveLength(1)
  expect(links[0]?.getAttribute("href")).toBe("/activity#did-not-run")
  expect(links[0]?.textContent).toContain("2 changes did not go through")
  expect(container.textContent).toContain("1 item needs you")
  expect(container.textContent).not.toContain("Nothing")
})

test("abroad, the date and what is due follow the owner's own time zone", async () => {
  // Already the 24th on this device, still the 23rd at home.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 1) })
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((url) =>
        Promise.resolve(
          toUrlString(url).includes("/today/due-soon")
            ? Response.json({
                timezone: "America/Denver",
                fromDate: "2026-12-23",
                throughDate: "2027-03-22",
                entries: [
                  {
                    id: 1,
                    action: "Lorem ipsum",
                    party: null,
                    dueAt: "2026-12-23",
                    direction: null,
                    entity: {
                      id: "e-1",
                      name: "Personal",
                      kind: "personal",
                      tag: "personal",
                    },
                    source: {
                      documentId: "1".repeat(64),
                      span: { start: 0, end: 5 },
                    },
                  },
                ],
                nextOffset: null,
              })
            : new Response(null, { status: 404 })
        )
      )
    )
    await render()
    expect(
      container.querySelector("h1")?.nextElementSibling?.textContent
    ).toContain("Wednesday, December 23")
    const due = container.querySelector('[aria-labelledby="due-soon-heading"]')
    expect(due?.querySelector("ul li")?.textContent).toContain("Today")
    expect(due?.textContent).not.toContain("overdue")
  } finally {
    vi.useRealTimers()
  }
})

test("a malformed response is an error, not a list", async () => {
  const fetchMock = vi.fn<typeof fetch>((url) => {
    const urlStr = toUrlString(url)
    if (urlStr.includes("/api/gate/approvals")) {
      return Promise.resolve(Response.json({ intents: [{ id: 1 }] }))
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  })
  vi.stubGlobal("fetch", fetchMock)
  await render()
  expect(
    container.querySelector(
      '[aria-labelledby="needs-you-heading"] [role="alert"]'
    )?.textContent
  ).toBe("Couldn't load what needs you.")
})

test("Retry asks the gate again and shows the list", async () => {
  const gateMock = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ intents: pendingIntents }))

  const fetchMock = vi.fn<typeof fetch>((url) => {
    const urlStr = toUrlString(url)
    if (urlStr.includes("/api/gate/approvals")) {
      return gateMock()
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  })
  vi.stubGlobal("fetch", fetchMock)
  await render()
  const retry = [
    ...container.querySelectorAll<HTMLButtonElement>(
      '[aria-labelledby="needs-you-heading"] button'
    ),
  ].find((b) => b.textContent === "Retry")
  expect(retry).toBeDefined()
  await act(async () => {
    retry?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(gateMock).toHaveBeenCalledTimes(2)
  expect(
    container.querySelectorAll('[aria-labelledby="needs-you-heading"] li')
  ).toHaveLength(2)
})

test("coming back reads every card again, and one that cannot be read keeps its rows", async () => {
  let gate: () => Promise<Response> = () =>
    Promise.resolve(Response.json({ intents: pendingIntents }))
  let events: () => Promise<Response> = () =>
    Promise.resolve(Response.json(eventsReply))
  const asked: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) => {
      const urlStr = toUrlString(url)
      asked.push(urlStr.split("?")[0] ?? "")
      if (urlStr.includes("/api/gate/approvals")) return gate()
      if (urlStr.includes("/today/events")) return events()
      return Promise.resolve(new Response(null, { status: 404 }))
    })
  )
  await render()
  const firstReads = asked.splice(0).sort()
  const list = '[aria-labelledby="needs-you-heading"]'

  gate = () => Promise.resolve(Response.json({ intents: [pendingIntents[0]] }))
  events = () => Promise.reject(new TypeError("network"))
  await act(async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
    window.dispatchEvent(new Event("focus"))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  vi.restoreAllMocks()
  expect(asked.sort()).toEqual(firstReads)
  expect(container.querySelectorAll(`${list} li`)).toHaveLength(1)
  expect(container.textContent).toContain("1 item needs you")
  const shown = container.querySelector(
    '[aria-labelledby="today-events-heading"]'
  )
  expect(shown?.querySelectorAll("li")).toHaveLength(3)
  expect(shown?.querySelector('[role="alert"]')).toBeNull()
})

test("a 401 sends the user to Unlock, remembering the page", async () => {
  const replace = vi.fn()
  vi.stubGlobal("location", { pathname: "/", search: "?x=1", replace })
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 401 }))
    )
  )
  await render()
  expect(replace).toHaveBeenCalledWith("/unlock?next=%2F%3Fx%3D1&expired=1")
  expect(container.querySelector("[role=alert]")).toBeNull()
})

test("renders confirm.field row with title, confidence subtitle, blue Confirm chip, all of it a link to its card", async () => {
  const confirmIntent = {
    id: "intent-confirm-1",
    kind: "confirm.field",
    tier: "approval",
    state: "pending",
    origin: "proactive",
    createdAt: "2026-10-18T08:00:00.000Z",
    title: "Confirm Total: CHF 1,200.00",
    subtitle: "Read from a scan · 71% sure",
  } as const
  const fetchMock = vi.fn<typeof fetch>((url) => {
    const urlStr = toUrlString(url)
    if (urlStr.includes("/api/gate/approvals")) {
      return Promise.resolve(Response.json({ intents: [confirmIntent] }))
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  })
  vi.stubGlobal("fetch", fetchMock)
  await render()
  const row = container.querySelector(
    '[aria-labelledby="needs-you-heading"] li'
  )
  expect(row).not.toBeNull()
  expect(row?.textContent).toContain("Confirm Total: CHF 1,200.00")
  expect(row?.textContent).toContain("Read from a scan · 71% sure")
  expect(row?.textContent).toContain("Confirm")
  const reviewLink = row?.querySelector(
    'a[href="/queue?intent=intent-confirm-1"]'
  )
  expect(reviewLink).not.toBeNull()
  expect(reviewLink?.textContent).toContain("Confirm Total: CHF 1,200.00")
})

test("a row opens its own card and is named by the gate's title, or by what Things calls the to-do", async () => {
  const waiting = {
    tier: "approval",
    state: "pending",
    origin: "reactive",
  } as const
  const asked: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) => {
      const urlStr = toUrlString(url)
      if (urlStr.includes("/things/todos")) {
        asked.push(urlStr)
        return Promise.resolve(
          Response.json({
            todos: [{ id: "t/1", title: "Water the ferns", status: "open" }],
          })
        )
      }
      if (!urlStr.includes("/api/gate/approvals"))
        return Promise.resolve(new Response(null, { status: 404 }))
      return Promise.resolve(
        Response.json({
          intents: [
            {
              ...waiting,
              id: "i-add",
              kind: "things.add_todo",
              title: "Buy stamps",
              createdAt: "2026-10-18T06:00:00.000Z",
            },
            {
              ...waiting,
              id: "i-done",
              kind: "things.complete_todo",
              thingsTodoId: "t/1",
              createdAt: "2026-10-18T07:00:00.000Z",
            },
            {
              ...waiting,
              id: "i-gone",
              kind: "things.cancel_todo",
              thingsTodoId: "t-unknown",
              createdAt: "2026-10-18T08:00:00.000Z",
            },
          ],
        })
      )
    })
  )
  await render()
  const links = [
    ...container.querySelectorAll('[aria-labelledby="needs-you-heading"] li a'),
  ]
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/queue?intent=i-add",
    "/queue?intent=i-done",
    "/queue?intent=i-gone",
  ])
  const text = links.map((link) => link.textContent)
  expect(text[0]).toMatch(/^Buy stampsThings · Add a to-do · Waiting/)
  expect(text[1]).toMatch(/^Water the fernsThings · Complete a to-do · Waiting/)
  expect(text[2]).toMatch(/^Things · Cancel a to-doWaiting/)
  expect(asked).toEqual(["/api/core/things/todos?ids=t%2F1,t-unknown"])
})

const EVENTS_SELECTOR = '[aria-labelledby="today-events-heading"]'

test("lists the day's events from core, all day first then in start order", async () => {
  const fetchMock = vi.fn<typeof fetch>((url) =>
    Promise.resolve(
      toUrlString(url) === "/api/core/today/events"
        ? Response.json(eventsReply)
        : new Response(null, { status: 404 })
    )
  )
  vi.stubGlobal("fetch", fetchMock)
  await render()
  expect(
    [...container.querySelectorAll(`${EVENTS_SELECTOR} li`)].map(
      (li) => li.textContent
    )
  ).toEqual([
    "All dayAdipiscing elit",
    "09:30–10:15Sit amet consectetur",
    "14:00–15:00Lorem ipsum dolor",
  ])
})

test("Retry asks core for the events again and shows them", async () => {
  const coreMock = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(eventsReply))
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) =>
      toUrlString(url) === "/api/core/today/events"
        ? coreMock()
        : Promise.resolve(new Response(null, { status: 404 }))
    )
  )
  await render()
  expect(
    container.querySelector(`${EVENTS_SELECTOR} [role="alert"]`)?.textContent
  ).toBe("Couldn't load today's events.")
  const retry = [
    ...container.querySelectorAll<HTMLButtonElement>(
      `${EVENTS_SELECTOR} button`
    ),
  ].find((b) => b.textContent === "Retry")
  expect(retry).toBeDefined()
  await act(async () => {
    retry?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(coreMock).toHaveBeenCalledTimes(2)
  expect(container.querySelectorAll(`${EVENTS_SELECTOR} li`)).toHaveLength(3)
})

test("an event title is never logged, whether the load works or fails", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined)
  )
  try {
    for (const reply of [
      () => Response.json(eventsReply),
      () => new Response("Sit amet consectetur", { status: 500 }),
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>((url) =>
          Promise.resolve(
            toUrlString(url) === "/api/core/today/events"
              ? reply()
              : new Response(null, { status: 404 })
          )
        )
      )
      await render()
      act(() => root.unmount())
      root = createRoot(container)
    }
    const logged = spies
      .flatMap((spy) => spy.mock.calls)
      .flat()
      .join(" ")
    expect(logged).not.toContain("Sit amet")
    expect(logged).not.toContain("Lorem ipsum")
    expect(logged).not.toContain("Adipiscing")
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
})

test("opening a deferred confirm card from the brief navigates in the app, not with a page load", async () => {
  const assign = vi.fn()
  vi.stubGlobal("location", { pathname: "/", search: "", assign })
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      const urlStr = toUrlString(url)
      if (urlStr.includes("/api/gate/approvals"))
        return Promise.resolve(Response.json({ intents: [] }))
      if (urlStr.includes("/api/core/brief/latest"))
        return Promise.resolve(
          Response.json(
            briefWith([
              {
                kind: "deferred",
                text: 'Confirm total: "$12.00"',
                ledger: { type: "extraction", id: "17" },
              },
            ])
          )
        )
      if (init?.method === "POST")
        return Promise.resolve(
          Response.json(confirmCardResponse, { status: 201 })
        )
      return Promise.resolve(new Response(null, { status: 404 }))
    })
  )
  await render()
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(
        "section[aria-labelledby='morning-brief-deferred-heading'] button"
      )
      ?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(push).toHaveBeenCalledExactlyOnceWith(
    "/queue?intent=intent-extraction-fixture"
  )
  expect(assign).not.toHaveBeenCalled()
})

test("on a phone what needs you leads and the connector list ends the page", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 404 }))
    )
  )
  await render()
  /** The place of a card on a phone: the order class of the grid item it is in. */
  const place = (heading: string) => {
    const item = container
      .querySelector(`[aria-labelledby="${heading}"]`)
      ?.closest('[class*="order-"]:not(.contents)')
    return Number(/(?:^| )order-(\d)/.exec(item?.className ?? "")?.[1])
  }
  const headings = [
    "needs-you-heading",
    "morning-brief-heading",
    "today-connectors-heading",
  ]
  expect(headings.map(place)).toEqual([1, 2, 3])
})

test("says when this phone's alerts stopped", async () => {
  storeRegistration("sub-1")
  vi.stubGlobal("PushManager", class {})
  vi.stubGlobal("Notification", { permission: "granted" })
  const pushManager = { getSubscription: () => Promise.resolve(null) }
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      ready: Promise.resolve({ pushManager }),
    }),
  })
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) =>
      Promise.resolve(
        toUrlString(url) === "/api/gate/push/subscriptions"
          ? Response.json({ subscriptions: [] })
          : new Response(null, { status: 404 })
      )
    )
  )
  try {
    await render()
    expect(container.textContent).toContain("Alerts stopped on this device")
  } finally {
    act(() => root.unmount())
    root = createRoot(container)
    Reflect.deleteProperty(navigator, "serviceWorker")
    localStorage.clear()
  }
})
