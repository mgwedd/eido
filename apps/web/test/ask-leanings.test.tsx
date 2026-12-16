// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { withAskThreads } from "./ask-threads-stub"
import { LeaningsView } from "../components/ask-leanings"
import {
  questionsLabel,
  sinceLabel,
  loadLeanings,
  resetLeanings,
} from "../lib/ask-leanings"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"
import { counted, singleQuestion, uncounted } from "./fixtures/ask-leanings"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
// Dates are shown in the owner's time zone; pin one so the expected days do not depend on the machine.
const machineZone = process.env.TZ
beforeEach(() => {
  process.env.TZ = "America/Los_Angeles"
  window.history.replaceState(null, "", "/ask")
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  if (machineZone === undefined) delete process.env.TZ
  else process.env.TZ = machineZone
})

type Api = { get: () => Response; reset?: () => Response }
function stubApi(api: Api) {
  const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input)
    if (url === "/api/core/ask/leanings" && init?.method === undefined)
      return Promise.resolve(api.get())
    if (url === "/api/core/ask/leanings/reset" && init?.method === "POST")
      return Promise.resolve(
        api.reset?.() ?? new Response(null, { status: 500 })
      )
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal("fetch", withAskThreads(fetchMock))
  return fetchMock
}
const text = () => container.textContent ?? ""
async function loaded(expected: string) {
  await waitUntil(() => text().includes(expected), `never showed ${expected}`)
}
/** When the confirmation is open its Reset leanings button comes first, above the page's own. */
function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].filter(
    (candidate) =>
      candidate.textContent === label ||
      candidate.getAttribute("aria-label") === label
  )[0]
  if (!found) throw new Error(`Button missing: ${label}`)
  return found
}
async function click(label: string) {
  const target = button(label)
  await act(async () => {
    target.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
async function mount(node: React.ReactNode) {
  await act(async () => {
    root.render(node)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const rowOf = (label: string, within: string) => {
  const card = [...container.querySelectorAll("h2")]
    .find((heading) => heading.textContent === within)
    ?.closest('[data-slot="card"]')
  const term = [...(card?.querySelectorAll("dt") ?? [])].find(
    (dt) => dt.textContent === label
  )
  return term?.nextElementSibling?.textContent
}

test(
  "shows the counts, the date and the order core sent",
  async () => {
    const fetchMock = stubApi({ get: () => Response.json(counted) })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("212 questions")
    expect(container.querySelector("h1")?.textContent).toBe("Leanings")
    expect(text()).toContain("Since Sep 14")
    expect(rowOf("Search", "Routes")).toBe("148")
    expect(rowOf("Read", "Routes")).toBe("31")
    expect(rowOf("Propose", "Routes")).toBe("22")
    expect(rowOf("Chat", "Routes")).toBe("11")
    expect(rowOf("Email", "Areas")).toBe("41")
    expect(rowOf("Calendar", "Areas")).toBe("33")
    expect(rowOf("Files", "Areas")).toBe("96")
    expect(rowOf("Things", "Areas")).toBe("18")
    expect(
      [...container.querySelectorAll("ol li")].map((li) => li.textContent)
    ).toEqual(["1 Files", "2 Email", "3 Calendar", "4 Things"])
    expect(text()).not.toContain("Default order")
    expect(button("Reset leanings").disabled).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "with nothing counted, shows the default order and cannot reset",
  async () => {
    stubApi({ get: () => Response.json(uncounted) })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("No questions counted yet")
    expect(text()).toContain("Default order")
    expect(
      [...container.querySelectorAll("ol li")].map((li) => li.textContent)
    ).toEqual(["1 Email", "2 Calendar", "3 Files", "4 Things"])
    expect(container.querySelector("h2")?.textContent).toBe("Capability order")
    expect(button("Reset leanings").disabled).toBe(true)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "says question in the singular for one",
  async () => {
    stubApi({ get: () => Response.json(singleQuestion) })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("1 question")
    expect(text()).not.toContain("1 questions")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "Back hands control to the caller",
  async () => {
    stubApi({ get: () => Response.json(counted) })
    const onBack = vi.fn()
    await mount(<LeaningsView onBack={onBack} />)
    await loaded("212 questions")
    await click("Back")
    expect(onBack).toHaveBeenCalledTimes(1)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "Cancel closes the confirmation and sends nothing",
  async () => {
    const fetchMock = stubApi({ get: () => Response.json(counted) })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("212 questions")
    await click("Reset leanings")
    expect(text()).toContain("Reset leanings?")
    expect(text()).toContain("212 questions")
    expect(document.activeElement).toBe(button("Cancel"))
    await click("Cancel")
    expect(text()).not.toContain("Reset leanings?")
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")
    ).toHaveLength(0)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "confirming posts the reset and shows the fresh, empty counts",
  async () => {
    const fetchMock = stubApi({
      get: () => Response.json(counted),
      reset: () => Response.json(uncounted),
    })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("212 questions")
    await click("Reset leanings")
    await click("Reset leanings")
    await loaded("Leanings reset. Counting from now.")
    expect(text()).toContain("No questions counted yet")
    expect(text()).not.toContain("212 questions")
    expect(text()).not.toContain("Reset leanings?")
    expect(button("Reset leanings").disabled).toBe(true)
    const posts = fetchMock.mock.calls.filter(
      ([, init]) => init?.method === "POST"
    )
    expect(posts.map(([url]) => String(url))).toEqual([
      "/api/core/ask/leanings/reset",
    ])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a failed reset keeps the counts and says so",
  async () => {
    stubApi({
      get: () => Response.json(counted),
      reset: () => new Response(null, { status: 500 }),
    })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("212 questions")
    await click("Reset leanings")
    await click("Reset leanings")
    await loaded("Couldn't reset leanings. They are unchanged.")
    expect(text()).toContain("212 questions")
    expect(text()).not.toContain("Reset leanings?")
    expect(button("Reset leanings").disabled).toBe(false)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a reset that cannot reach core is a failed reset",
  async () => {
    const fetchMock = vi.fn((input: unknown, init?: RequestInit) =>
      init?.method === "POST"
        ? Promise.reject(new TypeError("network"))
        : Promise.resolve(Response.json(counted))
    )
    vi.stubGlobal("fetch", fetchMock)
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("212 questions")
    await click("Reset leanings")
    await click("Reset leanings")
    await loaded("Couldn't reset leanings. They are unchanged.")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "Retry reloads after a failed load",
  async () => {
    let calls = 0
    const fetchMock = stubApi({
      get: () =>
        ++calls === 1
          ? new Response(null, { status: 500 })
          : Response.json(counted),
    })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("Couldn't load leanings. Try again.")
    expect(text()).not.toContain("212 questions")
    await click("Retry")
    await loaded("212 questions")
    expect(text()).not.toContain("Couldn't load leanings")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a body that is not leanings is a failed load",
  async () => {
    stubApi({ get: () => Response.json({ questions: "many" }) })
    await mount(<LeaningsView onBack={() => {}} />)
    await loaded("Couldn't load leanings. Try again.")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "the Leanings button opens the page and Back returns to the question box",
  async () => {
    stubApi({ get: () => Response.json(counted) })
    await mount(<AskView />)
    expect(container.querySelector("h1")?.textContent).toBe("Ask Eido")
    await click("Leanings")
    await loaded("212 questions")
    expect(container.querySelector("h1")?.textContent).toBe("Leanings")
    expect(
      container.querySelector<HTMLInputElement>("#ask-question")
    ).toBeNull()
    await click("Back")
    expect(container.querySelector("h1")?.textContent).toBe("Ask Eido")
    expect(
      container.querySelector<HTMLInputElement>("#ask-question")
    ).not.toBeNull()
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "searching from the leanings page leaves it",
  async () => {
    stubApi({ get: () => Response.json(counted) })
    await mount(<AskView />)
    await click("Leanings")
    await loaded("212 questions")
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(window.location.search).toBe("?search=")
    expect(container.querySelector("h1")?.textContent).not.toBe("Leanings")
  },
  WAITING_TEST_TIMEOUT_MS
)

test("questionsLabel counts with thousands separators", () => {
  expect(questionsLabel(1)).toBe("1 question")
  expect(questionsLabel(0)).toBe("0 questions")
  expect(questionsLabel(1234)).toBe("1,234 questions")
})

test("sinceLabel names the day, and the year only for an earlier year", () => {
  const now = new Date("2030-12-16T10:00:00Z")
  expect(sinceLabel("2030-09-14T08:00:00Z", now)).toBe("Since Sep 14")
  expect(sinceLabel("2029-09-14T08:00:00Z", now)).toBe("Since Sep 14, 2029")
  expect(sinceLabel(null, now)).toBeUndefined()
  expect(sinceLabel("not a date", now)).toBeUndefined()
})

test("sinceLabel names the day in the owner's time zone, not UTC", () => {
  const now = new Date("2030-12-16T10:00:00Z")
  // 03:00 UTC on Sep 15 is 20:00 on Sep 14 in Los Angeles.
  expect(sinceLabel("2030-09-15T03:00:00Z", now)).toBe("Since Sep 14")
  // 03:00 UTC on Jan 1 2030 is still Dec 31 2029 in Los Angeles.
  expect(sinceLabel("2030-01-01T03:00:00Z", now)).toBe("Since Dec 31, 2029")
})

test("loadLeanings and resetLeanings turn a thrown fetch into an error", async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
  const signal = new AbortController().signal
  expect(await loadLeanings(signal)).toEqual({ status: "error" })
  expect(await resetLeanings(signal)).toEqual({ status: "error" })
})
