// @vitest-environment happy-dom
import type { GateMessagesConversations } from "@eido/schemas"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  MessagesPickerView,
  ROWS_AT_ONCE,
} from "../components/messages-picker-view"
import { OpenThingProvider } from "../components/things/context"
import { connectionsChanged } from "@/lib/connections"
import {
  clearMessagesDraft,
  readMessagesDraft,
  saveMessagesDraft,
} from "@/lib/messages-draft"
import {
  data,
  many,
  now,
  pendingDraft,
  ruleDraft,
  setup,
  signedList,
} from "./fixtures/messages"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const LIST = "/api/gate/messages/conversations"
const NAMES = "/api/gate/messages/setup/contacts"

/** Answers the list from `answer` and anything else from `other`; returns the addresses asked. */
function gate(
  answer: () => Response,
  other: () => Response = () => Response.json({}, { status: 500 })
) {
  const urls: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      urls.push(input)
      return Promise.resolve(input === LIST ? answer() : other())
    })
  )
  return urls
}

const listing =
  (body: GateMessagesConversations = data) =>
  () =>
    Response.json(body)

let container: HTMLElement
let root: Root
const open = vi.fn()

beforeEach(() => {
  // The page reads "today" from the clock; fix it so the last-activity text is stable.
  vi.useFakeTimers({ toFake: ["Date"], now })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearMessagesDraft()
  open.mockClear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const view = (saved = false) => (
  <OpenThingProvider value={open}>
    <MessagesPickerView saved={saved} />
  </OpenThingProvider>
)

async function render(saved = false) {
  await act(async () => {
    root.render(view(saved))
    await settle()
  })
  await vi.waitFor(
    async () => {
      await act(settle)
      expect(container.querySelector('[aria-busy="true"]')).toBeNull()
    },
    { timeout: 15_000 }
  )
}

async function click(target: Element | undefined) {
  if (!(target instanceof HTMLElement)) throw new Error("nothing to click")
  await act(async () => {
    target.click()
    await settle()
  })
}

/** Something about the connections was signed or dropped on another card. */
async function changedElsewhere() {
  await act(async () => {
    connectionsChanged()
    await settle()
  })
  await act(settle)
}

const rows = () => [...container.querySelectorAll('[role="checkbox"]')]
const row = (name: string) => {
  const found = rows().find((r) => r.getAttribute("aria-label") === name)
  if (found === undefined) throw new Error(`no row ${name}`)
  return found
}
const checked = (name: string) => row(name).getAttribute("aria-checked")

const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent === name && b.getAttribute("role") !== "checkbox"
  )

const region = (name: string) =>
  container.querySelector(`[data-region="messages-${name}"]`)?.textContent

const section = (title: string) =>
  [...container.querySelectorAll("section")].find((s) =>
    s.querySelector("h3")?.textContent?.startsWith(title)
  )

async function search(text: string) {
  const input = container.querySelector("input")
  if (input === null) throw new Error("no search")
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(input, text)
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await settle()
  })
}

const SAM = "Sam Rivera +15555550101"
const SAM_WORK = "Sam Rivera +15555550105"
const FRIEND = "friend@example.invalid"
const SAMPLE = "sample@example.invalid"
const TRIP = "Trip planning: Ana Lima +15555550102, +15555550103"
const KIM = "Kim Osei +15555550109"
const EVERYONE = "Everyone I’ve written to"

describe("the rows", () => {
  test("one per person or group, the name first and its handle always with it", async () => {
    gate(listing())
    await render()
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual([
      SAM,
      FRIEND,
      SAM_WORK,
      "72345",
      KIM,
      SAMPLE,
      TRIP,
      "+15555550106, +15555550107",
    ])
    expect(row(SAM).textContent).toBe(
      "Sam Rivera+15555550101iMessage, SMS · Today 09:14 · partly open"
    )
    expect(row(FRIEND).textContent).toBe("friend@example.invalidiMessage · Mon")
    expect(row(TRIP).textContent).toBe(
      "Trip planningAna Lima +15555550102, +15555550103iMessage · Yesterday"
    )
    expect(row("+15555550106, +15555550107").textContent).toBe(
      "Group of 2+15555550106, +15555550107SMS · 2025"
    )
  })

  test("people and groups sit apart, each with how many are open", async () => {
    gate(listing())
    await render()
    expect(section("People")?.querySelector("h3")?.textContent).toBe(
      "People2 of 6 open"
    )
    expect(section("Groups")?.querySelector("h3")?.textContent).toBe(
      "Groups0 of 2 open"
    )
    expect(section("Groups")?.contains(row(TRIP))).toBe(true)
  })

  test("a partly open person is mixed, and a press opens the rest", async () => {
    gate(listing())
    await render()
    expect(checked(SAM)).toBe("mixed")
    await click(row(SAM))
    expect(checked(SAM)).toBe("true")
    expect(row(SAM).textContent).toContain("Opening")
    expect(readMessagesDraft()).toEqual({
      conversations: ["chat-sam", "chat-friend", "chat-sam-sms"],
    })
  })

  test("each row is a button a keyboard reaches, described by its services and change", async () => {
    gate(listing())
    await render()
    await click(row(FRIEND))
    const id = row(FRIEND).getAttribute("aria-describedby")
    expect(row(FRIEND).tagName).toBe("BUTTON")
    expect(container.querySelector(`[id="${id}"]`)?.textContent).toBe(
      "iMessage · MonClosing"
    )
  })
})

describe("the change", () => {
  test("starts with nothing to review", async () => {
    gate(listing())
    await render()
    expect(region("changes")).toBe("No changes")
    expect(button("Review")?.disabled).toBe(true)
    expect(button("Discard")).toBeUndefined()
  })

  test("is counted, kept in this tab, and goes to the review", async () => {
    gate(listing())
    await render()
    await click(row(SAMPLE))
    await click(row(FRIEND))
    expect(region("changes")).toBe("1 to open · 1 to close")
    await click(button("Review"))
    expect(open).toHaveBeenCalledWith("messages-review", {}, { full: true })
    expect(readMessagesDraft()).toEqual({
      conversations: ["chat-sam", "chat-sample"],
    })
  })

  test("pressed back, or discarded, it is forgotten", async () => {
    gate(listing())
    await render()
    await click(row(KIM))
    await click(row(KIM))
    expect(region("changes")).toBe("No changes")
    expect(readMessagesDraft()).toBeUndefined()
    await click(row(KIM))
    await click(button("Discard"))
    expect(checked(KIM)).toBe("false")
    expect(readMessagesDraft()).toBeUndefined()
  })

  test("comes back after a reload and can go on being edited", async () => {
    saveMessagesDraft(ruleDraft)
    gate(listing())
    await render()
    expect(button(EVERYONE)?.getAttribute("aria-pressed")).toBe("true")
    expect(checked(FRIEND)).toBe("false")
    expect(region("changes")).toBe("3 to open · 1 to close")
    await click(row(FRIEND))
    expect(readMessagesDraft()).toEqual({
      conversations: ["chat-trip"],
      everyoneWrittenTo: true,
    })
  })

  test("a kept edit that is the signed choice, but for a chat neither signed nor listed, is forgotten", async () => {
    saveMessagesDraft({ conversations: [...signedList.conversations, "gone"] })
    gate(listing())
    await render()
    expect(region("changes")).toBe("No changes")
    expect(readMessagesDraft()).toBeUndefined()
  })
})

describe("quick choices", () => {
  test("everyone written to turns the rule on and says it goes on opening people", async () => {
    gate(listing())
    await render()
    expect(region("rule")).toBeUndefined()
    await click(button(EVERYONE))
    expect(region("rule")).toBe("People you write to later open too.")
    expect(rows().map((r) => r.getAttribute("aria-checked"))).toEqual([
      "mixed",
      "true",
      "true",
      "false",
      "false",
      "true",
      "false",
      "false",
    ])
    expect(readMessagesDraft()).toEqual({
      conversations: [],
      everyoneWrittenTo: true,
    })
  })

  test("closing someone the rule opens is an exception; a group is still a pick", async () => {
    gate(listing())
    await render()
    await click(button(EVERYONE))
    await click(row(SAMPLE))
    await click(row(TRIP))
    expect(checked(SAMPLE)).toBe("false")
    expect(readMessagesDraft()).toEqual({
      conversations: ["chat-trip"],
      everyoneWrittenTo: true,
      except: ["chat-sample"],
    })
  })

  test("a contacts chip picks people, and pressing it again takes them off", async () => {
    gate(listing())
    await render()
    await click(button("In my contacts, last 30 days"))
    expect(readMessagesDraft()).toEqual({
      conversations: ["chat-sam", "chat-sam-sms"],
    })
    expect(
      button("In my contacts, last 30 days")?.getAttribute("aria-pressed")
    ).toBe("true")
    await click(button("In my contacts, last 30 days"))
    expect(readMessagesDraft()).toEqual({ conversations: [] })
  })

  test("None closes everything and then has nothing left to do", async () => {
    gate(listing())
    await render()
    await click(button("None"))
    expect(readMessagesDraft()).toEqual({ conversations: [] })
    expect(region("changes")).toBe("2 to close")
    expect(button("None")?.disabled).toBe(true)
  })

  test("a choice that could open nobody is not offered", async () => {
    gate(
      listing({
        ...data,
        contacts: "unknown",
        conversations: data.conversations.map((entry) => ({
          ...entry,
          names: [],
          conversation: { ...entry.conversation, writtenTo: undefined },
        })),
      })
    )
    await render()
    const group = container.querySelector('[aria-label="Quick choices"]')
    expect(
      [...(group?.querySelectorAll("button") ?? [])].map((b) => b.textContent)
    ).toEqual(["None"])
    expect(region("names")).toBeUndefined()
  })
})

describe("search", () => {
  test("looks through people and groups as you type, and says when nothing fits", async () => {
    gate(listing())
    await render()
    await search("ana")
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual([TRIP])
    expect(section("People")).toBeUndefined()
    await search("zzz")
    expect(rows()).toEqual([])
    expect(container.textContent).toContain("Nothing matches “zzz”.")
  })
})

describe("2000 conversations", () => {
  test("are drawn a hundred at a time, all searched, and focus goes on to the new rows", async () => {
    gate(listing(many(2000)))
    await render()
    expect(rows()).toHaveLength(ROWS_AT_ONCE)
    await click(button("Show 100 more"))
    expect(rows()).toHaveLength(2 * ROWS_AT_ONCE)
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "friend100@example.invalid"
    )
    await search("friend1999@")
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual([
      "friend1999@example.invalid",
    ])
    expect(button("Show 100 more")).toBeUndefined()
  }, 30_000)

  test("the rule opens the newest 1000 and says so", async () => {
    gate(listing(many(2000)))
    await render()
    await click(button(EVERYONE))
    expect(region("limit")).toBe(
      "eido reads 1,000 chats at most: the most recent ones are open."
    )
    expect(region("changes")).toBe("1000 to open")
    await search("friend1000@")
    expect(checked("friend1000@example.invalid")).toBe("false")
  }, 30_000)

  test("a full list of picks locks what is closed until one is closed", async () => {
    const full = many(1001)
    gate(
      listing({
        ...full,
        allowlist: {
          conversations: full.conversations
            .slice(0, 1000)
            .map((entry) => entry.conversation.guid),
        },
      })
    )
    await render()
    expect(region("limit")).toBe(
      "eido reads 1,000 chats at most. Close one to open another."
    )
    await search("friend1000@")
    expect(row("friend1000@example.invalid").hasAttribute("disabled")).toBe(
      true
    )
    await search("friend5@")
    await click(row("friend5@example.invalid"))
    await search("friend1000@")
    expect(row("friend1000@example.invalid").hasAttribute("disabled")).toBe(
      false
    )
  }, 30_000)
})

describe("names", () => {
  const unnamed: GateMessagesConversations = {
    ...data,
    contacts: "not_asked",
    conversations: data.conversations.map((entry) => ({ ...entry, names: [] })),
  }

  test("are asked for on a press, then read again without losing the edit", async () => {
    let granted = false
    const urls = gate(
      () => Response.json(granted ? data : unnamed),
      () => {
        granted = true
        return Response.json(setup())
      }
    )
    await render()
    await click(row("+15555550109"))
    await click(button("Show names"))
    await vi.waitFor(async () => {
      await act(settle)
      expect(checked(KIM)).toBe("true")
    })
    expect(urls).toEqual([LIST, NAMES, LIST])
    expect(region("names")).toBeUndefined()
  })

  test("refused on the Mac, the line says where the switch is", async () => {
    gate(listing(unnamed), () => Response.json(setup({ contacts: "denied" })))
    await render()
    await click(button("Show names"))
    expect(region("names")).toBe(
      "No names yet. On the Mac, open System Settings › Privacy & Security › Contacts and turn on eido-messages-reader."
    )
  })

  test("a request that fails says so and can be made again", async () => {
    gate(listing(unnamed))
    await render()
    await click(button("Show names"))
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not ask for names. Try again."
    )
    expect(button("Show names")?.disabled).toBe(false)
  })
})

describe("the saved line", () => {
  const SAVED = "Your choice is in use."

  test("shows after a choice was confirmed, and goes with the next edit", async () => {
    gate(listing())
    await render(true)
    expect(region("saved")).toBe(SAVED)
    await click(row(KIM))
    expect(region("saved")).toBeUndefined()
  })

  test("is gone once the connections are read again, and absent on an ordinary visit", async () => {
    gate(listing())
    await render(true)
    await changedElsewhere()
    expect(region("saved")).toBeUndefined()
    act(() => root.render(null))
    await render()
    expect(region("saved")).toBeUndefined()
  })
})

describe("a review that ends elsewhere", () => {
  test("cancelled, the edit here is forgotten too and the rows are read again", async () => {
    saveMessagesDraft(pendingDraft)
    const urls = gate(listing())
    await render()
    clearMessagesDraft()
    await changedElsewhere()
    expect(urls).toEqual([LIST, LIST])
    expect(region("changes")).toBe("No changes")
    expect(readMessagesDraft()).toBeUndefined()
  })

  test("a change to something else leaves the edit, and one that cannot be read the rows", async () => {
    let up = true
    gate(() => (up ? Response.json(data) : Response.json({}, { status: 502 })))
    await render()
    await click(row(KIM))
    await changedElsewhere()
    expect(region("changes")).toBe("1 to open")
    up = false
    await changedElsewhere()
    expect(region("changes")).toBe("1 to open")
  })
})

describe("when the reader cannot be read", () => {
  test.each([
    ["unavailable", "Try again"],
    ["auth_failed", "Check again"],
  ])("after %s, %s asks again and shows the rows", async (code, name) => {
    let up = false
    const urls = gate(() =>
      up
        ? Response.json(data)
        : Response.json({ code, message: "x" }, { status: 502 })
    )
    await render()
    up = true
    await click(button(name))
    await vi.waitFor(async () => {
      await act(settle)
      expect(checked(SAM)).toBe("mixed")
    })
    expect(urls).toEqual([LIST, LIST])
  })

  test.each([
    ["the list", () => Response.json({}, { status: 401 })],
    ["names", listing({ ...data, contacts: "not_asked" })],
  ])(
    "an expired session at %s sends the owner to unlock",
    async (_name, answer) => {
      const replace = vi.fn()
      vi.stubGlobal("location", {
        ...window.location,
        replace,
        pathname: "/",
        search: "?open=messages&full=1",
      })
      gate(answer, () => Response.json({}, { status: 401 }))
      await act(async () => {
        root.render(view())
        await settle()
      })
      await act(settle)
      const names = button("Show names")
      if (names !== undefined) await click(names)
      await vi.waitFor(() =>
        expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
      )
    }
  )
})

test("the edit waiting for its signature is the kept one", async () => {
  saveMessagesDraft(pendingDraft)
  gate(listing())
  await render()
  expect(region("changes")).toBe("2 to open · 1 to close")
  expect(readMessagesDraft()).toEqual(pendingDraft)
})
