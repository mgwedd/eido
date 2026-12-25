// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { QueueCountProvider } from "../components/queue-count"
import { ServerFactsProvider } from "../components/things/server-facts"
import { clearUserCaches } from "../lib/clear-user-caches"
import { readOpenCards } from "../lib/open-cards"
import { withAskThreads } from "./ask-threads-stub"
import { answered, chatReply } from "./fixtures/ask"
import { listOf, rentalListed } from "./fixtures/ask-threads"
import { needsCalendarReply, proposedOne } from "./fixtures/proposals"
import { queued } from "./fixtures/queue"
import { heard } from "./fake-things"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../components/things", () => import("./fake-things"))

let container: HTMLElement
let root: Root
let asks: ReturnType<typeof vi.fn<typeof fetch>>

beforeEach(() => {
  window.history.replaceState(null, "", "/")
  heard.length = 0
  asks = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(answered)))
  vi.stubGlobal(
    "fetch",
    withAskThreads(
      (input, init) =>
        input === "/api/gate/approvals"
          ? Promise.resolve(Response.json({ intents: queued }))
          : input === "/api/gate/access"
            ? Promise.resolve(new Response(null, { status: 503 }))
            : typeof input === "string" && input.startsWith("/api/core/mail/")
              ? Promise.resolve(Response.json({ signals: [] }))
              : asks(input, init),
      { list: listOf(rentalListed) }
    )
  )
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearUserCaches()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const settle = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const mount = (address = "/", devPanel = false) => {
  window.history.replaceState(null, "", address)
  return settle(() =>
    root.render(
      <ServerFactsProvider value={{ devPanel }}>
        <QueueCountProvider>
          <AskView />
        </QueueCountProvider>
      </ServerFactsProvider>
    )
  )
}
/** What a reload does: the page starts over, and only this tab's storage is left. */
const reload = async (address = "/") => {
  act(() => root.unmount())
  root = createRoot(container)
  await mount(address)
}
const cards = () =>
  [...document.querySelectorAll<HTMLElement>("[data-thing]")].map(
    (card) => card.dataset["thing"]
  )
const card = (kind: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(`[data-thing="${kind}"]`)
  if (!found) throw new Error(`No ${kind} card`)
  return found
}
const layer = () => document.querySelector("[data-full-size]")
const button = (label: string, within: ParentNode = document) => {
  const found = [...within.querySelectorAll<HTMLElement>("button")].find(
    (candidate) =>
      candidate.textContent === label ||
      candidate.getAttribute("aria-label") === label
  )
  if (!found) throw new Error(`Button missing: ${label}`)
  return found
}
const press = (label: string, within?: ParentNode) =>
  settle(() => button(label, within).click())
const chip = (label: string) => {
  const strip = document.querySelector('[aria-label="Shortcuts"]')
  const found = [...(strip?.querySelectorAll("button") ?? [])].find(
    (candidate) => candidate.textContent?.startsWith(label)
  )
  return settle(() => found?.click())
}
const box = () => {
  const found = document.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!found) throw new Error("Question box missing")
  return found
}
const write = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  settle(() => {
    const prototype =
      field instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
const send = async (text: string) => {
  await write(box(), text)
  await settle(() =>
    box().form?.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    )
  )
}
const key = (
  name: string,
  init: KeyboardEventInit = {},
  target: Element = document.body
) =>
  settle(() =>
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: name,
        bubbles: true,
        cancelable: true,
        ...init,
      })
    )
  )
const back = () =>
  act(async () => {
    window.history.back()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

describe("opening things", () => {
  test("an empty address opens My day, and leaves the keyboard alone", async () => {
    await mount()
    expect(cards()).toEqual(["day"])
    expect(document.activeElement).toBe(document.body)
  })

  test("the chips open their cards after what is there, and the new card takes the keyboard", async () => {
    await mount()
    await chip("Bills and dates")
    await chip("Waiting for you")
    expect(cards()).toEqual(["day", "bills", "waiting"])
    expect(document.activeElement).toBe(card("waiting"))
  })

  test("the count of what waits stands on its shortcut, also when no card says it", async () => {
    await mount("/?open=bills")
    expect(cards()).toEqual(["bills"])
    expect(document.querySelector("header")?.textContent).not.toMatch(/\d/)
    const shortcut = document.querySelector(
      '[aria-label="Shortcuts"] [aria-label="Waiting for you, 1"]'
    )
    expect(shortcut?.textContent).toBe("Waiting for you1")
    await settle(() =>
      shortcut?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    )
    expect(cards()).toEqual(["bills", "waiting"])
  })

  test("the same thing again folds the older card into one line that opens it", async () => {
    await mount("/?open=bills&status=overdue")
    await chip("My day")
    await chip("Bills and dates")
    expect(cards()).toEqual(["day", "bills"])
    expect(card("bills").textContent).toContain("bills {}")
    await press("Bills and dates, earlier")
    expect(cards()).toEqual(["day", "bills"])
    expect(card("bills").textContent).toContain('bills {"status":"overdue"}')
    await chip("My day")
    await chip("Bills and dates")
    // One fold for each thing, however often it was opened.
    expect(
      [...container.querySelectorAll("button")].filter((candidate) =>
        candidate.textContent?.startsWith("Bills and dates, earlier")
      )
    ).toHaveLength(1)
  })

  test("opening what is already last starts it afresh in its place", async () => {
    await mount()
    await chip("My day")
    expect(cards()).toEqual(["day"])
    expect(container.textContent).not.toContain("earlier")
  })

  test("a card names itself, and has its usual name until it does", async () => {
    await mount()
    expect(card("day").querySelector("h2")?.textContent).toBe("My day")
    await press("day title")
    expect(card("day").querySelector("h2")?.textContent).toBe("3 of them")
  })

  test("one broken card says so, and the chat and the other cards go on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    await mount()
    await chip("Bills and dates")
    button("day break").focus()
    await press("day break")
    await settle(() => {})
    // The pressed button went with the card, so what stands there now has the keyboard.
    expect(document.activeElement).toBe(button("Retry"))
    expect(card("day").querySelector('[role="alert"]')?.textContent).toBe(
      "This card stopped working."
    )
    expect(card("bills").textContent).toContain("bills {}")
    expect(box().disabled).toBe(false)
    await press("Retry")
    expect(card("day").textContent).toContain("day {}")
  })
})

describe("words that name a thing", () => {
  test.each(["what's waiting?", "Approvals", "show the queue please"])(
    "%s opens the card under the owner's words, with no request to core",
    async (words) => {
      await mount()
      await send(words)
      expect(cards()).toEqual(["day", "waiting"])
      expect(
        [...container.querySelectorAll('[aria-label="Your question"]')].map(
          (bubble) => bubble.textContent
        )
      ).toEqual([words])
      expect(asks).not.toHaveBeenCalled()
      expect(box().value).toBe("")
    }
  )

  test("anything else is a question for core", async () => {
    await mount()
    await send("what's waiting at the post office")
    expect(asks.mock.calls.map((call) => call[0])).toEqual(["/api/core/ask"])
    expect(cards()).toEqual(["day"])
  })

  test("typing keeps the keyboard in the box", async () => {
    await mount()
    box().focus()
    await send("bills")
    expect(document.activeElement).toBe(box())
  })
})

describe("a request that core needs a choice for", () => {
  test("asks in the chat, and opens what then waits under the answer", async () => {
    asks
      .mockResolvedValueOnce(
        Response.json({
          ...answered,
          route: "propose",
          followUps: [],
          citations: [],
          answer:
            "Nothing was proposed: more than one calendar or list could hold it.",
          proposalResult: needsCalendarReply,
        })
      )
      .mockResolvedValueOnce(Response.json(proposedOne))
    await mount()
    await send("Lunch with Cleo on Friday")
    expect(container.textContent).toContain("Which calendar?")
    expect(container.textContent).not.toContain("Nothing was proposed")
    act(() => box().focus())
    await press("Work")
    // It opened by itself, so what is typed next still goes to the box.
    expect(document.activeElement).toBe(box())
    expect(asks.mock.calls[1]?.[1]?.body).toBe(
      '{"text":"Lunch with Cleo on Friday","picks":{"appleCalendar":"cal-work"}}'
    )
    expect(card("waiting").textContent).toContain(
      'waiting {"intent":"intent-approval-1"}'
    )
  })

  test("what opens with an answer leaves the keyboard alone, and it goes back to the box", async () => {
    asks.mockResolvedValueOnce(
      Response.json({
        ...answered,
        route: "propose",
        followUps: [],
        citations: [],
        proposalResult: proposedOne,
      })
    )
    await mount()
    await send("Remind me to buy paper")
    expect(cards()).toEqual(["day", "waiting"])
    expect(card("waiting").contains(document.activeElement)).toBe(false)
    expect(document.activeElement).toBe(box())
  })

  test("a change that reached the gate before Stop is shown, and its words leave the box", async () => {
    let answer: (response: Response) => void = () => undefined
    asks.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        answer = resolve
      })
    )
    await mount()
    await send("Remind me to buy paper")
    await press("Stop")
    expect(box().value).toBe("Remind me to buy paper")
    expect(cards()).toEqual(["day"])
    await act(async () => {
      answer(
        Response.json({
          ...answered,
          route: "propose",
          followUps: [],
          citations: [],
          proposalResult: proposedOne,
        })
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(cards()).toEqual(["day", "waiting"])
    expect(box().value).toBe("")
  })

  test.each([
    ["the model is down", () => new Response(null, { status: 503 })],
    [
      "this hour's requests are used up",
      () =>
        Response.json({
          ...answered,
          status: "refused",
          answer: "",
          route: "propose",
          reason: "the hourly proposal limit is reached",
          followUps: [],
          citations: [],
        }),
    ],
  ])("when %s the words can be kept as a to-do", async (_why, reply) => {
    asks
      .mockResolvedValueOnce(reply())
      .mockResolvedValueOnce(
        Response.json({ id: "int_4", tier: "approval", state: "pending" })
      )
    await mount()
    await send("Buy printer paper")
    await press("Add it to Things as written")
    expect(asks.mock.calls[1]?.[0]).toBe("/api/core/intents")
    expect(card("waiting").textContent).toContain('{"intent":"int_4"}')
  })
})

const proposing = {
  ...answered,
  route: "propose",
  followUps: [],
  citations: [],
  proposalResult: proposedOne,
}
const field = (kind: string) => {
  const found = card(kind).querySelector("input")
  if (!found) throw new Error(`No field in ${kind}`)
  return found
}

describe("a card that comes while the owner is in another", () => {
  const FURTHER = "Waiting for you, further down"
  const further = () =>
    [...document.querySelectorAll("button")].filter(
      ({ textContent }) => textContent === FURTHER
    )

  test("is announced near the box, and the way to it is one press", async () => {
    let answer: (response: Response) => void = () => undefined
    asks.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await mount("/?open=bills")
    await send("Remind me to buy paper")
    act(() => field("bills").focus())
    const scrolled = vi.spyOn(Element.prototype, "scrollTo")
    await settle(() => answer(Response.json(proposing)))
    await settle(() => undefined)
    expect(cards()).toEqual(["bills", "waiting"])
    expect(document.activeElement).toBe(field("bills"))
    expect(scrolled).not.toHaveBeenCalled()
    expect(further()[0]?.closest('[role="status"]')).not.toBeNull()

    await press(FURTHER)
    expect(document.activeElement).toBe(card("waiting"))
    expect(further()).toEqual([])
  })

  test("is simply shown when the owner was in the box", async () => {
    asks.mockResolvedValueOnce(Response.json(proposing))
    await mount("/?open=bills")
    act(() => field("bills").focus())
    act(() => box().focus())
    await send("Remind me to buy paper")
    expect(cards()).toEqual(["bills", "waiting"])
    expect(further()).toEqual([])
  })
})

describe("something not saved in a card", () => {
  const edit = async () => {
    await mount("/?open=bills&status=open")
    await press("bills edit")
    await write(field("bills"), "half a change")
  }

  test("outlives other cards of its kind, and asking for it brings it back", async () => {
    await edit()
    await chip("My day")
    await press("bills all")
    await settle(() => button("Close full size").click())
    await chip("Bills and dates")
    expect(cards()).toEqual(["day", "bills"])
    expect(field("bills").value).toBe("half a change")
    expect(document.activeElement).toBe(card("bills"))
    // Saved, it folds like any other.
    await press("bills save")
    await chip("My day")
    await chip("Bills and dates")
    expect(field("bills").value).toBe("")
  })

  test("is asked about before another conversation opens, and before the page goes", async () => {
    const leaves = () => {
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return !event.defaultPrevented
    }
    await edit()
    expect(leaves()).toBe(false)
    const link = document.createElement("a")
    link.href = "/?thread=conv-rental"
    const go = async () => {
      card("bills").append(link)
      await settle(() => link.click())
    }
    const asking = () => document.querySelector('[role="alertdialog"]')
    await go()
    expect(asking()?.textContent).toContain(
      "What you changed in Bills and dates is not saved."
    )
    await press("Stay")
    expect(field("bills").value).toBe("half a change")
    await go()
    await press("Leave")
    expect(cards()).toEqual([])
    expect(container.textContent).toContain("Rental taxes")
    expect(leaves()).toBe(true)
  })
})

describe("a session that ends under a question", () => {
  test("keeps its words, the conversation and the card for after signing in", async () => {
    const away = vi
      .spyOn(window.location, "replace")
      .mockImplementation(() => undefined)
    await mount("/?thread=conv-rental&open=bills&status=open")
    expect(cards()).toEqual(["bills"])
    expect(container.textContent).toContain("Rental taxes")
    asks.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await send("What did the roofer charge?")
    expect(away).toHaveBeenCalledTimes(1)
    const unlock = new URL(String(away.mock.calls[0]?.[0]), "http://e.invalid")
    expect(unlock.pathname).toBe("/unlock")

    // The unlock page, for a session that ran out in this tab.
    clearUserCaches({ keepWork: true })
    await reload(unlock.searchParams.get("next") ?? "")
    expect(box().value).toBe("What did the roofer charge?")
    expect(container.textContent).toContain("Rental taxes")
    expect(card("bills").textContent).toContain('bills {"status":"open"}')
  })
})

describe("what the search found", () => {
  const LEASE = "a".repeat(64)
  const MAIL = "b".repeat(64)

  test("shows above the words while they are written, and opens the document", async () => {
    const encoder = new TextEncoder()
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined
    asks.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start: (started) => {
            stream = started
          },
        }),
        { headers: { "content-type": "text/event-stream" } }
      )
    )
    const event = (name: string, data: unknown) =>
      act(async () => {
        stream?.enqueue(
          encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    await mount()
    await send("When does the lease end?")
    await event("found", {
      items: [
        { documentId: LEASE, source: "files", title: "Lease.pdf" },
        { documentId: MAIL, source: "gmail" },
      ],
    })
    const links = () =>
      [...container.querySelectorAll('[aria-label="Found"] a')].map((link) => [
        link.textContent,
        link.getAttribute("href"),
      ])
    expect(links()).toEqual([
      ["Lease.pdf", `/?open=document&id=${LEASE}`],
      ["Gmail", `/?open=document&id=${MAIL}`],
    ])
    await event("delta", { text: "In March" })
    expect(
      container.querySelector('[aria-label="eido\'s answer so far"]')
        ?.textContent
    ).toBe("In March")
    await settle(() =>
      container
        .querySelector<HTMLAnchorElement>('[aria-label="Found"] a')
        ?.click()
    )
    expect(card("document").textContent).toContain(`document {"id":"${LEASE}"}`)
    await event("final", answered)
    expect(links()).toEqual([])
    expect(container.querySelector("article")).not.toBeNull()
  })
})

describe("the address", () => {
  test("opens its thing once and is then clean, so a reload does not open it twice", async () => {
    await mount("/?open=waiting&intent=int_1&other=x")
    expect(cards()).toEqual(["waiting"])
    expect(card("waiting").textContent).toContain('waiting {"intent":"int_1"}')
    expect(window.location.pathname + window.location.search).toBe("/")
    await reload()
    expect(cards()).toEqual(["waiting"])
    expect(card("waiting").textContent).toContain('waiting {"intent":"int_1"}')
  })

  test.each([
    ["/?open=connections#gmail", "connections", '{"connector":"gmail"}'],
    ["/?open=look#simplefin", "connections", '{"connector":"simplefin"}'],
    ["/?open=look#notifications", "look", "{}"],
    ["/?open=done#not-run", "done", "{}"],
  ])("%s lands on %s", async (address, kind, params) => {
    await mount(address)
    expect(cards()).toEqual([kind])
    expect(card(kind).textContent).toContain(`${kind} ${params}`)
    expect(window.location.hash).toBe("")
  })

  test("the router is told the address is clean, so the same one opens again later", async () => {
    // The router keeps its own mark in the state, and ignores a change that carries it.
    const heardByRouter: unknown[] = []
    const replace = window.history.replaceState.bind(window.history)
    vi.spyOn(window.history, "replaceState").mockImplementation(
      (state: unknown, unused, url) => {
        const own = typeof state === "object" && state && "__NA" in state
        if (!own && url !== undefined) heardByRouter.push(url)
        replace(state, unused, url)
      }
    )
    window.history.replaceState({ __NA: true }, "", "/?open=bills")
    await settle(() => root.render(<AskView />))
    expect(heardByRouter).toEqual(["/"])
  })

  test("something that is no thing opens the chat as usual", async () => {
    await mount("/?open=nonsense")
    expect(cards()).toEqual(["day"])
  })

  test("the developer card opens only where the panel is on", async () => {
    await mount("/?open=dev")
    expect(cards()).toEqual([])
    await reload("/")
    expect(cards()).toEqual(["day"])
    act(() => root.unmount())
    root = createRoot(container)
    await mount("/?open=dev", true)
    expect(cards()).toContain("dev")
    // The next process has it off, and the tab still remembers the card.
    await reload("/")
    expect(cards()).not.toContain("dev")
  })
})

describe("cards across a reload", () => {
  test("come back as they were, folded ones folded, and hold no content", async () => {
    await mount()
    await chip("Bills and dates")
    await press("bills document")
    await chip("My day")
    await write(
      card("bills").querySelector("input") as HTMLInputElement,
      "private words"
    )
    expect(JSON.stringify(window.sessionStorage)).not.toContain("private words")
    await reload()
    expect(cards()).toEqual(["bills", "document", "day"])
    expect(button("My day, earlier")).toBeDefined()
    expect(card("document").textContent).toContain('{"id":"abc"}')
  })

  test("signing out leaves none", async () => {
    await mount("/?open=bills")
    expect(readOpenCards()).toHaveLength(1)
    clearUserCaches()
    expect(readOpenCards()).toEqual([])
  })
})

describe("full size", () => {
  test("is the same card over the chat, with what was typed in it, and Back closes it", async () => {
    await mount()
    await write(
      card("day").querySelector("input") as HTMLInputElement,
      "half typed"
    )
    await press("Open full size", card("day"))
    expect(layer()?.contains(card("day"))).toBe(true)
    expect(layer()?.getAttribute("aria-modal")).toBe("true")
    expect(
      card("day").querySelector("[data-size]")?.getAttribute("data-size")
    ).toBe("full")
    expect(card("day").querySelector("input")?.value).toBe("half typed")
    expect(container.querySelector("[inert]")).not.toBeNull()
    await back()
    expect(layer()).toBeNull()
    expect(container.contains(card("day"))).toBe(true)
    expect(card("day").querySelector("input")?.value).toBe("half typed")
    expect(document.activeElement).toBe(button("Open full size", card("day")))
  })

  test("a card that asks for all of itself grows in place", async () => {
    await mount()
    await press("day all")
    expect(cards()).toEqual(["day"])
    expect(layer()?.contains(card("day"))).toBe(true)
  })

  test("a thing opened from it is full size too, and Back returns to the first", async () => {
    await mount("/?open=bills&full=1")
    expect(layer()?.contains(card("bills"))).toBe(true)
    await press("bills document")
    expect(layer()?.contains(card("document"))).toBe(true)
    await back()
    expect(layer()?.contains(card("bills"))).toBe(true)
    await back()
    expect(layer()).toBeNull()
    expect(cards()).toEqual(["bills", "document"])
  })

  test("one of a list opened at full size leads back to the list, with what was typed in it", async () => {
    await mount("/?open=bills")
    await press("bills all")
    await write(
      card("bills").querySelector("input") as HTMLInputElement,
      "half typed"
    )
    const shown = () => layer()?.querySelector("[data-testid] p")?.textContent
    await press("bills one", layer() ?? document)
    expect(shown()).toBe('bills {"entity":"9"}')
    await back()
    expect(shown()).toBe("bills {}")
    expect(layer()?.querySelector("input")?.value).toBe("half typed")
    await back()
    expect(layer()).toBeNull()
    // The chat is as it was: the list, and not the one opened from it.
    expect(cards()).toEqual(["bills"])
    expect(card("bills").textContent).toContain("bills {}")
  })

  test("a reload at full size still leads back to the list", async () => {
    await mount("/?open=bills&full=1")
    await press("bills one")
    act(() => root.unmount())
    root = createRoot(container)
    await settle(() => root.render(<AskView />))
    await back()
    expect(layer()?.textContent).toContain("bills {}")
  })

  test("Close and Esc close it, but not while a prompt is over it", async () => {
    await mount("/?open=bills&full=1")
    const prompt = document.createElement("div")
    prompt.setAttribute("role", "dialog")
    document.body.append(prompt)
    await key("Escape")
    expect(layer()).not.toBeNull()
    prompt.remove()
    await key("Escape")
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(layer()).toBeNull()
    await press("Open full size")
    await press("Close full size")
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(layer()).toBeNull()
  })

  test("/ leaves it for the question box", async () => {
    await mount("/?open=bills&full=1")
    await key("/")
    await settle(() => {})
    expect(layer()).toBeNull()
    expect(document.activeElement).toBe(box())
  })

  test("a reload keeps it full size", async () => {
    await mount("/?open=bills&full=1")
    act(() => root.unmount())
    root = createRoot(container)
    await settle(() => root.render(<AskView />))
    expect(layer()?.contains(card("bills"))).toBe(true)
  })
})

describe("links", () => {
  const follow = async (label: string, init: MouseEventInit = {}) => {
    const link = [...document.querySelectorAll("a")].find(
      (candidate) => candidate.textContent === label
    )
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ...init,
    })
    await settle(() => link?.dispatchEvent(event))
    return event.defaultPrevented
  }

  test("a link to a thing opens its card without loading the page", async () => {
    await mount()
    expect(await follow("day replies")).toBe(true)
    expect(card("replies").textContent).toContain('replies {"entity":"7"}')
  })

  test("so does an address from before the chat", async () => {
    await mount()
    expect(await follow("day old link")).toBe(true)
    expect(card("waiting").textContent).toContain('{"intent":"int_9"}')
  })

  test("another site, and a click that asks for a new tab, are the browser's", async () => {
    await mount()
    expect(await follow("day away")).toBe(false)
    expect(await follow("day replies", { metaKey: true })).toBe(false)
    expect(cards()).toEqual(["day"])
  })
})

test("where core says a change is made is a link to its card, and no other address is", async () => {
  asks.mockResolvedValueOnce(
    Response.json({
      ...chatReply,
      answer:
        "Do it at Recovery (/?open=recovery). Not at (/?open=nonsense) or (/?open=waiting&intent=1).",
    })
  )
  await mount()
  await send("Change my recovery code")
  const reply = container.querySelector('[aria-label="eido\'s answer"]')
  expect(reply?.textContent).toBe(
    "Do it at Recovery (Open). Not at (/?open=nonsense) or (/?open=waiting&intent=1)."
  )
  expect(reply?.querySelectorAll("a")).toHaveLength(1)
  await settle(() => reply?.querySelector("a")?.click())
  expect(cards()).toEqual(["day", "recovery"])
})

describe("keys", () => {
  test("act on the card opened last, or the one the owner touched", async () => {
    await mount()
    await chip("Waiting for you")
    await key("j")
    expect(heard).toEqual(["waiting j"])
    await settle(() => card("day").querySelector("input")?.focus())
    await settle(() => card("day").querySelector("input")?.blur())
    await key("k")
    expect(heard).toEqual(["waiting j", "day k"])
  })

  test("act on the full-size card and on none behind it", async () => {
    await mount()
    await chip("Bills and dates")
    await press("Open full size", card("day"))
    await key("a")
    expect(heard).toEqual(["day a"])
  })

  test("g then a key opens a thing, and Esc leaves the box so that keys work again", async () => {
    await mount()
    box().focus()
    await key("Escape", {}, box())
    expect(document.activeElement).toBe(document.body)
    await key("g")
    await key("l")
    expect(cards()).toEqual(["day", "bills"])
  })
})

describe("a tapped alert with the chat open", () => {
  const worker = () => {
    const target = new EventTarget()
    vi.stubGlobal("navigator", {
      ...navigator,
      serviceWorker: Object.assign(target, {
        getRegistration: () => Promise.resolve(undefined),
      }),
    })
    return (data: unknown) =>
      settle(() => target.dispatchEvent(new MessageEvent("message", { data })))
  }

  test("opens its card", async () => {
    const post = worker()
    await mount()
    await post({ type: "eido:open", search: "?open=done&run=run-1&x=1" })
    expect(cards()).toEqual(["day", "done"])
    expect(card("done").textContent).toContain('done {"run":"run-1"}')
  })

  test.each([
    { type: "eido:open", search: "?open=nonsense" },
    { type: "eido:open" },
    { type: "other", search: "?open=done" },
    "eido:refresh",
    null,
  ])("%j opens nothing", async (data) => {
    const post = worker()
    await mount()
    await post(data)
    expect(cards()).toEqual(["day"])
  })
})

describe("Everything", () => {
  const field = () => {
    const found = document.querySelector<HTMLInputElement>('[role="combobox"]')
    if (!found) throw new Error("Everything is not open")
    return found
  }
  const options = () =>
    [...document.querySelectorAll('[role="option"]')].map(
      (option) => option.querySelector("span")?.textContent
    )
  const selected = () =>
    document
      .querySelector('[role="option"][aria-selected="true"]')
      ?.querySelector("span")?.textContent

  test("lists what eido has by group, with what waits, the shortcuts and the way out", async () => {
    await mount()
    await key("k", { metaKey: true })
    expect(
      [...document.querySelectorAll('[role="group"][aria-label] h3')].map(
        (heading) => heading.textContent
      )
    ).toEqual(["Now", "Look up", "Change", "Settings"])
    expect(options()).toContain("Keyboard shortcuts")
    expect(options()).toContain("Sign out")
    expect(options()).not.toContain("Developer")
    expect(
      document.querySelector("#everything-waiting")?.textContent
    ).toContain("1 waiting")
    await key("k", { metaKey: true }, field())
    expect(document.querySelector('[role="combobox"]')).toBeNull()
  })

  test("finds by title and by other words, moves with the arrows and opens with Enter", async () => {
    await mount()
    await press("Everything⌘K")
    await write(field(), "undo")
    expect(options()[0]).toBe("What eido did")
    await write(field(), "documents")
    expect(options()).toEqual([
      "Documents",
      "Collections",
      "Ask eido: documents",
      "Search documents: documents",
      "Search past chats: documents",
    ])
    expect(selected()).toBe("Documents")
    await key("ArrowDown", {}, field())
    expect(selected()).toBe("Collections")
    await key("ArrowUp", {}, field())
    await key("ArrowUp", {}, field())
    expect(selected()).toBe("Search past chats: documents")
    await key("ArrowDown", {}, field())
    await key("ArrowDown", {}, field())
    await key("Enter", {}, field())
    expect(cards()).toEqual(["day", "collections"])
  })

  test("sends what is typed as a question", async () => {
    await mount()
    await key("k", { ctrlKey: true })
    await write(field(), "bills")
    await settle(() =>
      document.querySelector<HTMLElement>("#everything-ask")?.click()
    )
    expect(asks).toHaveBeenCalledOnce()
    expect(asks.mock.calls[0]?.[1]?.body).toContain('"question":"bills"')
    expect(cards()).toEqual(["day"])
  })

  test("looks for what is typed in the documents", async () => {
    await mount()
    await key("k", { ctrlKey: true })
    await write(field(), "boiler")
    expect(options()).toEqual([
      "Ask eido: boiler",
      "Search documents: boiler",
      "Search past chats: boiler",
    ])
    await settle(() =>
      document.querySelector<HTMLElement>("#everything-documents")?.click()
    )
    expect(card("documents").textContent).toContain('documents {"q":"boiler"}')
  })

  test("while a question runs, another waits in the box", async () => {
    asks.mockImplementation(() => new Promise(() => {}))
    await mount()
    await send("When does the lease end?")
    await key("k", { metaKey: true })
    await write(field(), "And the deposit?")
    await key("Enter", {}, field())
    expect(asks).toHaveBeenCalledOnce()
    expect(box().value).toBe("And the deposit?")
  })

  test("searches past chats for what is typed", async () => {
    await mount()
    await key("k", { metaKey: true })
    await write(field(), "roof")
    await settle(() =>
      document.querySelector<HTMLElement>("#everything-past")?.click()
    )
    expect(card("chats").textContent).toContain('chats {"search":"roof"}')
  })

  test("opens the shortcut legend", async () => {
    await mount()
    await key("k", { metaKey: true })
    await write(field(), "keyboard")
    await settle(() =>
      document.querySelector<HTMLElement>("#everything-legend")?.click()
    )
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(document.body.textContent).toContain("Inactive while you type")
  })
})
