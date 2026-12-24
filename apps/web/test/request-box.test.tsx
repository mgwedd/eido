// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import QueuePage from "../app/(shell)/queue/page"
import { QueueWorkspace } from "../components/queue-workspace"
import { RequestBox, refusedMessage } from "../components/request-box"
import { takeAskSeed } from "../lib/ask-seed"
import { clearTextDrafts, readTextDraft } from "../lib/text-draft"
import {
  ambiguousReply,
  needsCalendarReply,
  needsConnectorReply,
  needsReminderListReply,
  needsThingsListReply,
  proposedTwo,
  refusedReply,
  rejectedReply,
} from "./fixtures/proposals"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}))

const push = vi.fn()
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/queue",
}))

let container: HTMLElement
let root: Root
beforeEach(() => {
  push.mockClear()
  takeAskSeed()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearTextDrafts()
  vi.unstubAllGlobals()
})

async function flush(action: () => void) {
  await act(() => Promise.resolve().then(action))
}
function textarea(): HTMLTextAreaElement {
  const field = container.querySelector("textarea")
  if (!field) throw new Error("Request textarea missing")
  return field
}
function propose(): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    'button[type="submit"]'
  )
  if (!button) throw new Error("Propose button missing")
  return button
}
async function type(value: string) {
  const field = textarea()
  await flush(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
async function submit() {
  await flush(() => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  })
}

describe("RequestBox draft", () => {
  const open = () =>
    flush(() => root.render(<RequestBox onProposed={() => undefined} />))
  const leaveAndReturn = async () => {
    act(() => root.unmount())
    root = createRoot(container)
    await open()
  }

  test("what was typed is still there after leaving the page", async () => {
    await open()
    await type("Remind me to call the plumber")
    await leaveAndReturn()
    expect(textarea().value).toBe("Remind me to call the plumber")
  })

  test("a request in flight is not offered again after leaving the page", async () => {
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}))
    await open()
    await type("Remind me to call the plumber")
    await submit()
    expect(textarea().value).toBe("Remind me to call the plumber")
    await leaveAndReturn()
    expect(textarea().value).toBe("")
  })

  test("a request that failed is kept again", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Load failed")))
    await open()
    await type("Remind me to call the plumber")
    await submit()
    expect(readTextDraft("request")).toBe("Remind me to call the plumber")
  })
})

describe("RequestBox", () => {
  test("sends the request to /proposals, clears the box, lists each intent with its Activity link and tells the queue to reload", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(proposedTwo))
    )
    vi.stubGlobal("fetch", fetcher)
    const onProposed = vi.fn()
    await flush(() => root.render(<RequestBox onProposed={onProposed} />))
    await type("  Remind me to call the plumber  ")
    await submit()
    expect(fetcher.mock.calls).toHaveLength(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe("/api/core/proposals")
    expect(fetcher.mock.calls[0]?.[1]?.body).toBe(
      '{"text":"Remind me to call the plumber"}'
    )
    expect(textarea().value).toBe("")
    expect(onProposed.mock.calls).toEqual([["intent-approval-1"]])
    const links = [...container.querySelectorAll("li a")]
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/activity?intent=intent-approval-1",
      "/activity?intent=intent-auto-2",
    ])
    const rows = [...container.querySelectorAll("li")].map((row) =>
      row.textContent?.replace(/Activity$/, "")
    )
    expect(rows).toEqual([
      "Email · SendSent to the Queue for your approval",
      "Buy stampsThings · Add a to-doDone",
    ])
  })

  test("with the model down, one press proposes the words as a to-do and opens its card in the queue", async () => {
    const sent: [string, unknown][] = []
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input, init) => {
        const url = typeof input === "string" ? input : ""
        sent.push([
          url,
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        ])
        return Promise.resolve(
          url === "/api/core/intents"
            ? Response.json({
                id: "intent-kept-4",
                tier: "approval",
                state: "pending",
              })
            : Response.json(
                { error: { code: "busy", message: "busy" } },
                { status: 503 }
              )
        )
      })
    )
    const onProposed = vi.fn()
    await flush(() => root.render(<RequestBox onProposed={onProposed} />))
    await type("Buy printer paper Thursday")
    await submit()
    // What is typed after the failure is a different thought.
    await type("something typed meanwhile")
    await flush(() => choiceButton("Add it to Things as written")?.click())
    expect(sent.at(-1)).toEqual([
      "/api/core/intents",
      {
        intent: {
          kind: "things.add_todo",
          args: { title: "Buy printer paper Thursday" },
        },
        origin: "reactive",
      },
    ])
    expect(onProposed.mock.calls).toEqual([["intent-kept-4"]])
    expect(container.querySelector("li")?.textContent).toBe(
      "Buy printer paper ThursdayThings · Add a to-doSent to the Queue for your approvalActivity"
    )
    expect(choiceButton("Add it to Things as written")).toBeUndefined()
  })

  test("with the Mac out of reach the words cannot be kept there, so it is not offered", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Load failed")))
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    await type("Buy printer paper Thursday")
    await submit()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    expect(choiceButton("Add it to Things as written")).toBeUndefined()
  })

  test("Propose is disabled for an empty or blank box, and the counter follows the text", async () => {
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    expect(propose().disabled).toBe(true)
    expect(container.textContent).toContain("0 / 2000")
    await type("   ")
    expect(propose().disabled).toBe(true)
    await type("Call the plumber")
    expect(propose().disabled).toBe(false)
    expect(container.textContent).toContain("16 / 2000")
  })

  test("while a request runs the button reads Proposing…, is disabled, and a second submit sends nothing", async () => {
    let finish: (response: Response) => void = () => {}
    const fetcher = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve
        })
    )
    vi.stubGlobal("fetch", fetcher)
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    await type("Call the plumber")
    await submit()
    await submit()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(propose().textContent).toBe("Proposing…")
    expect(propose().disabled).toBe(true)
    await flush(() => finish(Response.json(proposedTwo)))
    expect(propose().textContent).toBe("Propose")
  })

  test("a reply that proposed nothing keeps the text for another try and does not reload the queue", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(rejectedReply)))
    const onProposed = vi.fn()
    await flush(() => root.render(<RequestBox onProposed={onProposed} />))
    await type("Do the thing")
    await submit()
    expect(textarea().value).toBe("Do the thing")
    expect(onProposed).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Eido couldn't turn that into an action. Try rewording it."
    )
  })

  test("a mail connector question resends the same text on the connector the owner picks", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(needsConnectorReply))
      .mockResolvedValueOnce(Response.json(proposedTwo))
    vi.stubGlobal("fetch", fetcher)
    const onProposed = vi.fn()
    await flush(() => root.render(<RequestBox onProposed={onProposed} />))
    await type("Email Sam the notes")
    await submit()
    expect(onProposed).not.toHaveBeenCalled()
    expect(textarea().value).toBe("Email Sam the notes")
    const choices = [
      ...container.querySelectorAll<HTMLButtonElement>('button[type="button"]'),
    ].filter((button) => button.textContent?.includes("proton"))
    expect(choices).toHaveLength(1)
    await type("something typed meanwhile")
    await flush(() => choices[0]?.click())
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(
      '{"text":"Email Sam the notes","connector":"proton-mail"}'
    )
    expect(onProposed).toHaveBeenCalledTimes(1)
  })

  const choiceButton = (label: string): HTMLButtonElement | undefined =>
    [
      ...container.querySelectorAll<HTMLButtonElement>('button[type="button"]'),
    ].find((button) => button.textContent === label)

  test("a calendar question lists the Helper's calendars and picking one resends the same text with it", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(needsCalendarReply))
      .mockResolvedValueOnce(Response.json(proposedTwo))
    vi.stubGlobal("fetch", fetcher)
    const onProposed = vi.fn()
    await flush(() => root.render(<RequestBox onProposed={onProposed} />))
    await type("Lunch with Cleo on Friday")
    await submit()
    expect(choiceButton("Personal")).toBeDefined()
    await type("something typed meanwhile")
    await flush(() => choiceButton("Work")?.click())
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(
      '{"text":"Lunch with Cleo on Friday","picks":{"appleCalendar":"cal-work"}}'
    )
    expect(onProposed).toHaveBeenCalledTimes(1)
  })

  test("a request asked about twice, a calendar then a list, is sent with both picks", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(needsCalendarReply))
      .mockResolvedValueOnce(Response.json(needsReminderListReply))
      .mockResolvedValueOnce(Response.json(proposedTwo))
    vi.stubGlobal("fetch", fetcher)
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    await type("Lunch with Cleo, and remind me to call her")
    await submit()
    await flush(() => choiceButton("Work")?.click())
    await flush(() => choiceButton("Groceries")?.click())
    expect(fetcher.mock.calls[2]?.[1]?.body).toBe(
      '{"text":"Lunch with Cleo, and remind me to call her","picks":{"appleCalendar":"cal-work","appleReminderList":"list-groceries"}}'
    )
  })

  test("a picked Things list is sent again with the request", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(needsThingsListReply))
      .mockResolvedValueOnce(Response.json(proposedTwo))
    vi.stubGlobal("fetch", fetcher)
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    await type("Add a todo to oil the shed hinges")
    await submit()
    await flush(() => choiceButton("Garden shed")?.click())
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(
      '{"text":"Add a todo to oil the shed hinges","picks":{"thingsList":"project:proj-garden"}}'
    )
  })

  test("a new request after a question starts with no picks", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(needsCalendarReply))
      .mockResolvedValueOnce(Response.json(rejectedReply))
      .mockResolvedValueOnce(Response.json(proposedTwo))
    vi.stubGlobal("fetch", fetcher)
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    await type("Lunch with Cleo")
    await submit()
    await flush(() => choiceButton("Work")?.click())
    await type("Call the plumber")
    await submit()
    expect(fetcher.mock.calls[2]?.[1]?.body).toBe('{"text":"Call the plumber"}')
  })

  test.each([
    ["Enter", {}, 1],
    ["Ctrl+Enter", { ctrlKey: true }, 1],
    ["Cmd+Enter", { metaKey: true }, 1],
    ["Shift+Enter", { shiftKey: true }, 0],
    ["Enter while an input method composes", { isComposing: true }, 0],
  ])("%s: %j sends %i request", async (_name, keys, sent) => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(proposedTwo))
    )
    vi.stubGlobal("fetch", fetcher)
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    await type("Call the plumber")
    await flush(() => {
      textarea().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          ...keys,
        })
      )
    })
    expect(fetcher).toHaveBeenCalledTimes(sent)
  })

  test("an ended session sends the owner to unlock and comes back to this page", async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", {
      pathname: "/queue",
      search: "?a=1",
      replace,
    })
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json(
          { error: { code: "unauthenticated", message: "sign in" } },
          { status: 401 }
        )
      )
    )
    await flush(() => root.render(<RequestBox onProposed={() => {}} />))
    await type("Call the plumber")
    await submit()
    expect(replace).toHaveBeenCalledWith(
      "/unlock?next=%2Fqueue%3Fa%3D1&expired=1"
    )
    expect(textarea().value).toBe("Call the plumber")
  })
})

describe("RequestBox when the gate refuses the proposal", () => {
  test("every intent refused by policy opens Ask with a seed of the request, kind and reason only", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(ambiguousReply)))
    const onProposed = vi.fn()
    await flush(() => root.render(<RequestBox onProposed={onProposed} />))
    await type("Email Sam the notes")
    await submit()
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith("/ask")
    expect(takeAskSeed()).toEqual({
      question:
        'Eido couldn\'t make this request: "Email Sam the notes". The gate refused email.send (ambiguous_operation). Which connector or setting is behind that, and how do I change it?',
      request: "Email Sam the notes",
    })
  })

  test("a refusal that is not policy stays in the box and does not open Ask", async () => {
    for (const reply of [rejectedReply, refusedReply]) {
      vi.stubGlobal("fetch", () => Promise.resolve(Response.json(reply)))
      await flush(() => root.render(<RequestBox onProposed={() => {}} />))
      await type("Do the thing")
      await submit()
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      expect(textarea().value).toBe("Do the thing")
      expect(push).not.toHaveBeenCalled()
      expect(takeAskSeed()).toBeUndefined()
      await flush(() => root.render(<div />))
    }
  })

  test("the gate being unreachable or failing stays in the box and does not open Ask", async () => {
    const failures: (() => Promise<Response>)[] = [
      () => Promise.reject(new TypeError("network")),
      () => Promise.resolve(new Response(null, { status: 502 })),
      () => Promise.resolve(new Response(null, { status: 500 })),
    ]
    for (const failure of failures) {
      vi.stubGlobal("fetch", failure)
      await flush(() => root.render(<RequestBox onProposed={() => {}} />))
      await type("Do the thing")
      await submit()
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      expect(textarea().value).toBe("Do the thing")
      expect(push).not.toHaveBeenCalled()
      expect(takeAskSeed()).toBeUndefined()
      await flush(() => root.render(<div />))
    }
  })
})

describe("Queue page with the request box", () => {
  const gate = (urls: string[]) =>
    vi.fn((url: string) => {
      urls.push(url)
      if (url.endsWith("/proposals"))
        return Promise.resolve(Response.json(proposedTwo))
      if (url.endsWith("/approvals"))
        return Promise.resolve(Response.json({ intents: [] }))
      return Promise.resolve(new Response(null, { status: 404 }))
    })

  test("a proposal reloads the waiting list", async () => {
    const urls: string[] = []
    vi.stubGlobal("fetch", gate(urls))
    await flush(() => root.render(<QueueWorkspace />))
    const loads = () => urls.filter((url) => url.endsWith("/approvals")).length
    expect(loads()).toBe(1)
    await type("Remind me to call the plumber")
    await submit()
    expect(urls.filter((url) => url.endsWith("/proposals"))).toHaveLength(1)
    expect(loads()).toBe(2)
  })

  test("the page puts the box above the queue's own heading", async () => {
    vi.stubGlobal("fetch", gate([]))
    const page = await QueuePage({ searchParams: Promise.resolve({}) })
    await flush(() => root.render(page))
    const form = container.querySelector("form")
    const heading = container.querySelector("h1")
    if (!form || !heading) throw new Error("Form or heading missing")
    expect(heading.textContent).toBe("Queue")
    expect(
      form.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING
    ).not.toBe(0)
  })
})

describe("refusedMessage", () => {
  test("a refusal for another reason says Eido couldn't work on it, without the code", () => {
    expect(refusedMessage("no_reply_seed")).toBe(
      "Eido couldn't work on that request. Try again."
    )
  })
})
