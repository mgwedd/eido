// @vitest-environment happy-dom
import type { GateMessagesConversations } from "@eido/schemas"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  MAX_ALLOWED_CONVERSATIONS,
  MessagesPickerView,
} from "../components/messages-picker-view"
import { OpenThingProvider } from "../components/things/context"
import { connectionsChanged } from "@/lib/connections"
import {
  clearMessagesDraft,
  readMessagesDraft,
  saveMessagesDraft,
} from "@/lib/messages-draft"
import { entries, now, pendingDraft, signedList } from "./fixtures/messages"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const LIST = "/api/gate/messages/conversations"

function gate(answer: () => Response, urls: string[] = []) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      urls.push(input)
      return Promise.resolve(answer())
    })
  )
  return urls
}

const listing =
  (body: GateMessagesConversations = entries) =>
  () =>
    Response.json(body)

let container: HTMLElement
let root: Root
const open = vi.fn()

beforeEach(() => {
  // The page reads "today" from the clock; fix it so the last-activity column is stable.
  open.mockReset()
  vi.useFakeTimers({ toFake: ["Date"], now })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearMessagesDraft()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function render(saved = false) {
  await act(async () => {
    root.render(
      <OpenThingProvider value={open}>
        <MessagesPickerView saved={saved} />
      </OpenThingProvider>
    )
    await settle()
  })
  await vi.waitFor(async () => {
    await act(settle)
    expect(container.querySelector('[aria-busy="true"]')).toBeNull()
  })
}

async function click(target: Element) {
  await act(async () => {
    ;(target as HTMLElement).click()
    await settle()
  })
}

const checkbox = (name: string) => {
  const found = container.querySelector(
    `[role="checkbox"][aria-label="${name}"]`
  )
  if (found === null) throw new Error(`no checkbox ${name}`)
  return found as HTMLElement
}

/** A table checkbox (Base UI) says aria-disabled; a phone card is a button with disabled. */
const locked = (target: HTMLElement) =>
  target.hasAttribute("disabled") ||
  target.getAttribute("aria-disabled") === "true"

const button = (name: RegExp) =>
  [...container.querySelectorAll("button")].find((b) =>
    name.test(b.textContent ?? "")
  )

const changes = () =>
  container.querySelector('[data-region="messages-changes"]')?.textContent

const rowText = (name: string) => checkbox(name).closest("tr")?.textContent

const many: GateMessagesConversations = {
  conversations: Array.from(
    { length: MAX_ALLOWED_CONVERSATIONS + 1 },
    (_, index) => ({
      conversation: {
        guid: `chat-${String(index).padStart(4, "0")}`,
        service: "iMessage" as const,
        style: "direct" as const,
        displayName: null,
        participants: [`friend${index}@example.invalid`],
        lastMessageAt: null,
      },
      approved: index < MAX_ALLOWED_CONVERSATIONS,
    })
  ),
}

describe("the list", () => {
  test("shows each conversation's handles, service, type and last activity, and nothing else", async () => {
    gate(listing())
    await render()
    expect(rowText("Allow +1 555 0101")).toBe(
      "+1 555 0101iMessageDirectToday 09:14Allowed"
    )
    expect(rowText("Allow +1 555 0102, +1 555 0103, +1 555 0104")).toBe(
      "Trip planning+1 555 0102, +1 555 0103, +1 555 0104iMessageGroupYesterday"
    )
    expect(rowText("Allow +1 555 0105")).toBe("+1 555 0105SMSDirect3 Sep")
    expect(rowText("Allow sample@example.invalid")).toBe(
      "sample@example.invalidiMessageDirectNo activity"
    )
  })

  test("says how many of the conversations the signed list allows", async () => {
    gate(listing())
    await render()
    expect(container.textContent).toContain("2 of 6 conversations allowed")
  })

  test("asks the reader once", async () => {
    const urls = gate(listing())
    await render()
    expect(urls).toEqual([LIST])
  })

  test("starts with the signed rows ticked and Review change disabled", async () => {
    gate(listing())
    await render()
    expect(
      [...container.querySelectorAll('[role="checkbox"]')].map((box) =>
        box.getAttribute("aria-checked")
      )
    ).toEqual(["true", "false", "true", "false", "false", "false"])
    expect(button(/Review change/)?.disabled).toBe(true)
    expect(changes()).toBe("No changes")
  })
})

describe("toggling rows", () => {
  test("a ticked new row reads Adding and Review change opens the review", async () => {
    gate(listing())
    await render()
    await click(checkbox("Allow +1 555 0105"))
    expect(rowText("Allow +1 555 0105")).toContain("Adding")
    expect(changes()).toBe("1 to add · 0 to remove")
    await click(button(/Review change/) as HTMLElement)
    expect(open).toHaveBeenCalledWith("messages-review", {}, { full: true })
  })

  test("an unticked signed row reads Removing", async () => {
    gate(listing())
    await render()
    await click(checkbox("Allow friend@example.invalid"))
    expect(rowText("Allow friend@example.invalid")).toContain("Removing")
    expect(changes()).toBe("0 to add · 1 to remove")
  })

  test("putting a row back leaves nothing to review", async () => {
    gate(listing())
    await render()
    await click(checkbox("Allow +1 555 0105"))
    await click(checkbox("Allow +1 555 0105"))
    expect(changes()).toBe("No changes")
    expect(button(/Review change/)?.disabled).toBe(true)
  })

  test("Review change keeps the whole edited list, in the reader's order, for the review", async () => {
    gate(listing())
    await render()
    await click(checkbox("Allow sample@example.invalid"))
    await click(checkbox("Allow +1 555 0105"))
    await click(checkbox("Allow friend@example.invalid"))
    await click(button(/Review change/) as HTMLElement)
    expect(readMessagesDraft()).toEqual({
      conversations: ["chat-0001", "chat-0004", "chat-0006"],
    })
    expect(locked(checkbox("Allow +1 555 0105"))).toBe(true)
  })

  test("a toggle after a saved line clears it", async () => {
    gate(listing())
    await render(true)
    expect(
      container.querySelector('[data-region="messages-saved"]')?.textContent
    ).toBe("Allowed conversations updated.")
    await click(checkbox("Allow +1 555 0105"))
    expect(container.querySelector('[data-region="messages-saved"]')).toBeNull()
  })
})

describe("a change waiting for a signature", () => {
  test("locks the rows and offers the review instead of the footer", async () => {
    saveMessagesDraft(pendingDraft)
    gate(listing())
    await render()
    expect(
      container.querySelector('[data-slot="alert-title"]')?.textContent
    ).toBe("A change is waiting for your passkey")
    expect(locked(checkbox("Allow +1 555 0105"))).toBe(true)
    expect(rowText("Allow +1 555 0102, +1 555 0103, +1 555 0104")).toContain(
      "Adding"
    )
    expect(rowText("Allow friend@example.invalid")).toContain("Removing")
    expect(changes()).toBeUndefined()
    await click(button(/Review change/) as HTMLElement)
    expect(open).toHaveBeenCalledWith("messages-review", {}, { full: true })
  })

  test("a review that ends elsewhere unlocks the rows and reads the list again", async () => {
    saveMessagesDraft(pendingDraft)
    const urls = gate(listing())
    await render()
    clearMessagesDraft()
    await act(async () => {
      connectionsChanged()
      await settle()
    })
    await act(settle)
    expect(urls).toEqual([LIST, LIST])
    expect(locked(checkbox("Allow +1 555 0105"))).toBe(false)
    expect(container.querySelector('[data-slot="alert"]')).toBeNull()
  })

  test("a kept list that equals the signed one is not a change and is forgotten", async () => {
    saveMessagesDraft(signedList)
    gate(listing())
    await render()
    expect(container.querySelector('[data-slot="alert"]')).toBeNull()
    expect(readMessagesDraft()).toBeUndefined()
    expect(locked(checkbox("Allow +1 555 0105"))).toBe(false)
  })

  test("a kept guid the reader no longer reports does not count", async () => {
    saveMessagesDraft({ conversations: [...signedList.conversations, "gone"] })
    gate(listing())
    await render()
    expect(container.querySelector('[data-slot="alert"]')).toBeNull()
  })
})

describe("the saved line", () => {
  test("shows after signing, and not again once the list is read again", async () => {
    gate(listing())
    await render(true)
    const saved = () =>
      container.querySelector('[data-region="messages-saved"]')?.textContent
    expect(saved()).toBe("Allowed conversations updated.")
    await act(async () => {
      connectionsChanged()
      await settle()
    })
    await act(settle)
    expect(saved()).toBeUndefined()
  })

  test("is absent on an ordinary visit", async () => {
    gate(listing())
    await render()
    expect(container.querySelector('[data-region="messages-saved"]')).toBeNull()
  })
})

describe("when the reader cannot be read", () => {
  test("Try again asks again and shows the list once it answers", async () => {
    let up = false
    const urls = gate(() =>
      up
        ? Response.json(entries)
        : Response.json({ code: "unavailable", message: "x" }, { status: 502 })
    )
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The Messages reader on the Mac is not answering."
    )
    up = true
    await click(button(/Try again/) as HTMLElement)
    await vi.waitFor(async () => {
      await act(settle)
      expect(container.querySelector("table")).not.toBeNull()
    })
    expect(urls).toEqual([LIST, LIST])
  })

  test("Check again re-reads after Full Disk Access is granted", async () => {
    let granted = false
    gate(() =>
      granted
        ? Response.json(entries)
        : Response.json({ code: "auth_failed", message: "x" }, { status: 502 })
    )
    await render()
    granted = true
    await click(button(/Check again/) as HTMLElement)
    await vi.waitFor(async () => {
      await act(settle)
      expect(container.querySelector("table")).not.toBeNull()
    })
  })

  test("an expired session sends the owner to unlock", async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", {
      ...window.location,
      replace,
      pathname: "/admin/connectors/messages",
      search: "",
    })
    gate(() => Response.json({}, { status: 401 }))
    await act(async () => {
      root.render(<MessagesPickerView />)
      await settle()
    })
    await vi.waitFor(() =>
      expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
    )
  })
})

describe("the 200 conversation limit", () => {
  test("a full list leaves only unticking possible", async () => {
    gate(listing(many))
    await render()
    expect(locked(checkbox("Allow friend200@example.invalid"))).toBe(true)
    expect(locked(checkbox("Allow friend0@example.invalid"))).toBe(false)
    await click(checkbox("Allow friend0@example.invalid"))
    expect(locked(checkbox("Allow friend200@example.invalid"))).toBe(false)
  }, 30_000)
})

describe("on a phone", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
  })

  test("each conversation is one checkbox card that toggles", async () => {
    gate(listing())
    await render()
    expect(container.querySelector("table")).toBeNull()
    const card = checkbox("Allow +1 555 0105")
    expect(card.getAttribute("aria-checked")).toBe("false")
    await click(card)
    expect(checkbox("Allow +1 555 0105").getAttribute("aria-checked")).toBe(
      "true"
    )
    expect(checkbox("Allow +1 555 0105").textContent).toContain("Adding")
    expect(changes()).toBe("1 to add · 0 to remove")
  })

  test("a card names the service, type and last activity", async () => {
    gate(listing())
    await render()
    expect(checkbox("Allow +1 555 0101").textContent).toBe(
      "+1 555 0101iMessageDirectToday 09:14Allowed"
    )
  })

  test("cards are locked while a change waits", async () => {
    saveMessagesDraft(pendingDraft)
    gate(listing())
    await render()
    expect(locked(checkbox("Allow +1 555 0105"))).toBe(true)
  })

  test("a full list disables the unticked cards", async () => {
    gate(listing(many))
    await render()
    expect(locked(checkbox("Allow friend200@example.invalid"))).toBe(true)
    expect(locked(checkbox("Allow friend0@example.invalid"))).toBe(false)
  }, 30_000)
})
