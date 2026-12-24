// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { MessagesReviewView } from "../components/messages-review-view"
import { OpenThingProvider } from "../components/things/context"
import { onConnectionsChanged } from "@/lib/connections"
import {
  allowlistFrom,
  MESSAGES_FAILURES,
  type MessagesDevice,
} from "@/lib/messages-conversations"
import {
  clearMessagesDraft,
  readMessagesDraft,
  saveMessagesDraft,
} from "@/lib/messages-draft"
import {
  challengeHex,
  entries,
  pendingDraft,
  preparedFor,
} from "./fixtures/messages"
import { stubWebAuthnGlobals } from "./push-device"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const LIST = "/api/gate/messages/conversations"
const PREPARE = "/api/gate/messages/conversations/prepare"
const COMPLETE = "/api/gate/messages/conversations/complete"

/** What the picker would have asked to sign, in the reader's order. */
const request = allowlistFrom(
  entries.conversations,
  new Set(pendingDraft.conversations)
)

type Routes = Record<string, () => Response>

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status })
const apiError = (code: string, status: number) =>
  json({ code, message: "refused" }, status)

function gate(routes: Routes) {
  const calls: { url: string; body: unknown }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      })
      const handler = routes[input]
      return handler
        ? Promise.resolve(handler())
        : Promise.reject(new TypeError("net"))
    })
  )
  return calls
}

const reviewable: Routes = {
  [LIST]: json(entries),
  [PREPARE]: json(preparedFor(request)),
}

/** A passkey prompt the test settles by hand, or that follows the abort signal. */
function prompt() {
  let resolve: (value: Credential | null) => void = () => undefined
  const device: MessagesDevice = {
    rpId: "eido.example.invalid",
    getCredential: (options) =>
      new Promise((done, fail) => {
        resolve = done
        options.signal?.addEventListener("abort", () =>
          fail(new DOMException("aborted", "AbortError"))
        )
      }),
  }
  return {
    device,
    approve: () => resolve(new PublicKeyCredential()),
    dismiss: () => resolve(null),
  }
}

let container: HTMLElement
let root: Root
const open = vi.fn()
const changed = vi.fn()
let stop: () => void

beforeEach(() => {
  stubWebAuthnGlobals()
  open.mockReset()
  changed.mockReset()
  stop = onConnectionsChanged(changed)
  saveMessagesDraft(pendingDraft)
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  stop()
  clearMessagesDraft()
  vi.unstubAllGlobals()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** WebCrypto hashing resolves over many ticks: let the page work until it leaves preparing. */
async function render(device?: MessagesDevice, untilPrepared = true) {
  await act(async () => {
    root.render(
      <OpenThingProvider value={open}>
        <MessagesReviewView device={device} />
      </OpenThingProvider>
    )
    await settle()
  })
  if (untilPrepared)
    await vi.waitFor(async () => {
      await act(settle)
      expect(container.querySelector('[aria-busy="true"]')).toBeNull()
    })
}

const button = (name: RegExp) => {
  const found = [...container.querySelectorAll("button")].find((b) =>
    name.test(b.textContent ?? "")
  )
  if (found === undefined) throw new Error(`no button ${String(name)}`)
  return found
}

async function click(target: HTMLElement) {
  await act(async () => {
    target.click()
    await settle()
  })
}

const status = () =>
  container.querySelector('p[role="status"]')?.textContent ?? ""
const alertText = () =>
  container.querySelector('[role="alert"]')?.textContent ?? ""

async function sign(approve: () => void) {
  await act(async () => {
    approve()
    await settle()
  })
}

describe("reviewing", () => {
  test("prepares the edited list in the reader's order and nothing else", async () => {
    const calls = gate(reviewable)
    await render()
    expect(calls).toEqual([
      { url: LIST, body: undefined },
      { url: PREPARE, body: { allowlist: request } },
    ])
  })

  test("marks each conversation Keeping, Adding or Removing", async () => {
    gate(reviewable)
    await render()
    const rows = [...container.querySelectorAll("tbody tr")].map(
      (row) => row.textContent
    )
    expect(rows).toEqual([
      "+1 555 0101iMessageKeeping",
      "Trip planning+1 555 0102, +1 555 0103, +1 555 0104iMessageAdding",
      "friend@example.invalidiMessageRemoving",
      "sample@example.invalidiMessageAdding",
    ])
  })

  test("shows the challenge beside Sign", async () => {
    gate(reviewable)
    await render()
    expect(container.querySelector("p.text-sm .font-mono")?.textContent).toBe(
      challengeHex(preparedFor(request).challenge)
    )
  })

  test("explains what signing does on a desktop only", async () => {
    gate(reviewable)
    await render()
    expect(container.textContent).toContain(
      "The gate replaces the whole list. Conversations not listed here stop being readable."
    )
  })

  test("a phone gets cards and no explanation card", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    gate(reviewable)
    await render()
    expect(container.querySelector("table")).toBeNull()
    expect(
      container.querySelectorAll('ul[aria-label="Conversations"] li')
    ).toHaveLength(4)
    expect(container.textContent).not.toContain("What you sign")
  })

  test("without a kept list it says so, asks the gate nothing and leads back to the picker", async () => {
    clearMessagesDraft()
    const calls = gate(reviewable)
    await render()
    expect(status()).toBe("There is no change to review.")
    expect(calls).toEqual([])
    await click(button(/^Choose conversations$/))
    expect(open).toHaveBeenCalledWith("messages", {}, { full: true })
  })
})

describe("a shorter list", () => {
  const NARROW = "/api/gate/control/narrow"
  const shorter = allowlistFrom(entries.conversations, new Set(["chat-0001"]))
  const routes = {
    [LIST]: json(entries),
    [PREPARE]: json(preparedFor(shorter)),
  }
  beforeEach(() => saveMessagesDraft(shorter))

  test("is saved on a tap, with the list left and no passkey", async () => {
    const calls = gate({ ...routes, [NARROW]: json({}) })
    const { device } = prompt()
    const getCredential = vi.spyOn(device, "getCredential")
    await render(device)
    await click(button(/^Save$/))
    expect(calls.at(-1)).toEqual({
      url: NARROW,
      body: { target: "messages-conversations", value: shorter },
    })
    expect(getCredential).not.toHaveBeenCalled()
    expect(readMessagesDraft()).toBeUndefined()
  })

  test("is signed after all when the gate says it opens something", async () => {
    gate({ ...routes, [NARROW]: apiError("opens_access", 409) })
    await render(prompt().device)
    await click(button(/^Save$/))
    expect(button(/Sign with/).disabled).toBe(false)
    expect(readMessagesDraft()).toEqual(shorter)
  })

  test("says when the gate did not answer, and keeps the edit", async () => {
    gate(routes)
    await render(prompt().device)
    await click(button(/^Save$/))
    expect(alertText()).toContain("The gate did not answer. Nothing changed.")
    expect(readMessagesDraft()).toEqual(shorter)
  })
})

describe("signing", () => {
  test("Sign waits for the passkey, then stores the list and clears the kept one", async () => {
    const calls = gate({ ...reviewable, [COMPLETE]: json({ saved: true }) })
    const { device, approve } = prompt()
    await render(device)
    await click(button(/Sign with/))
    expect(status()).toBe("Waiting for your passkey…")
    expect(button(/Waiting for/).disabled).toBe(true)
    expect(button(/Waiting for/).getAttribute("aria-busy")).toBe("true")
    await sign(approve)
    await vi.waitFor(async () => {
      await act(settle)
      expect(status()).toBe("Signed. Allowed conversations updated.")
    })
    expect(calls.map((call) => call.url)).toEqual([LIST, PREPARE, COMPLETE])
    expect(calls[2]?.body).toMatchObject({ allowlist: request })
    expect(readMessagesDraft()).toBeUndefined()
    expect(changed).toHaveBeenCalledOnce()
    await click(button(/^Done$/))
    expect(open).toHaveBeenCalledWith(
      "messages",
      { saved: "1" },
      { full: true }
    )
  })

  test("a refused signature says nothing changed and offers to sign again", async () => {
    gate({ ...reviewable, [COMPLETE]: apiError("already_decided", 409) })
    const { device, approve } = prompt()
    await render(device)
    await click(button(/Sign with/))
    await sign(approve)
    await vi.waitFor(async () => {
      await act(settle)
      expect(alertText()).toBe(
        "The passkey was not accepted Nothing changed. Sign again to apply the list."
      )
    })
    expect(button(/Sign with/).disabled).toBe(false)
    expect(readMessagesDraft()).toEqual(pendingDraft)
  })

  test("a dismissed prompt returns to the review with no error", async () => {
    const calls = gate({ ...reviewable, [COMPLETE]: json({ saved: true }) })
    const { device, dismiss } = prompt()
    await render(device)
    await click(button(/Sign with/))
    await sign(dismiss)
    await vi.waitFor(async () => {
      await act(settle)
      expect(button(/Sign with/).disabled).toBe(false)
    })
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(calls.map((call) => call.url)).toEqual([LIST, PREPARE])
  })

  test("a gate that cannot check the signature reports it", async () => {
    gate({ ...reviewable, [COMPLETE]: apiError("unavailable", 503) })
    const { device, approve } = prompt()
    await render(device)
    await click(button(/Sign with/))
    await sign(approve)
    await vi.waitFor(async () => {
      await act(settle)
      expect(alertText()).toBe(MESSAGES_FAILURES.cannotCheck)
    })
  })

  test("an unreachable gate at complete shows the offline note", async () => {
    gate({ ...reviewable, [COMPLETE]: () => new Response("", { status: 502 }) })
    const { device, approve } = prompt()
    await render(device)
    await click(button(/Sign with/))
    await sign(approve)
    await vi.waitFor(async () => {
      await act(settle)
      expect(alertText()).toBe(MESSAGES_FAILURES.unreachable)
    })
  })

  test("an expired session at complete sends the owner to unlock", async () => {
    gate({ ...reviewable, [COMPLETE]: json({}, 401) })
    const replace = vi.fn()
    vi.stubGlobal("location", {
      ...window.location,
      replace,
      pathname: "/admin/connectors/messages/review",
      search: "",
    })
    const { device, approve } = prompt()
    await render(device)
    await click(button(/Sign with/))
    await sign(approve)
    await vi.waitFor(() =>
      expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
    )
  })
})

describe("cancelling", () => {
  test("Cancel discards the kept list and sends nothing", async () => {
    const calls = gate(reviewable)
    await render(prompt().device)
    await click(button(/^Cancel$/))
    expect(readMessagesDraft()).toBeUndefined()
    expect(open).toHaveBeenCalledWith("messages", {}, { full: true })
    expect(changed).toHaveBeenCalledOnce()
    expect(() => button(/Sign with/)).toThrow()
    expect(calls.map((call) => call.url)).toEqual([LIST, PREPARE])
  })

  test("Cancel while the passkey prompt is open closes it and sends nothing", async () => {
    const calls = gate({ ...reviewable, [COMPLETE]: json({ saved: true }) })
    await render(prompt().device)
    await click(button(/Sign with/))
    await click(button(/^Cancel$/))
    expect(calls.map((call) => call.url)).toEqual([LIST, PREPARE])
    expect(readMessagesDraft()).toBeUndefined()
    expect(status()).toBe("There is no change to review.")
  })
})

describe("when the list cannot be prepared", () => {
  test("a reader without Full Disk Access is named", async () => {
    gate({ [LIST]: apiError("auth_failed", 502) })
    await render()
    expect(alertText()).toBe(MESSAGES_FAILURES.noAccess)
  })

  test("a reader that is down shows the offline note", async () => {
    gate({ [LIST]: apiError("unavailable", 502) })
    await render()
    expect(alertText()).toBe(MESSAGES_FAILURES.readerDown)
  })

  test("a list the gate prepared differently is never signed", async () => {
    gate({
      ...reviewable,
      [PREPARE]: json(preparedFor({ conversations: ["chat-0001"] })),
    })
    await render()
    expect(alertText()).toBe(MESSAGES_FAILURES.mismatch)
    expect(() => button(/Sign with/)).toThrow()
  })

  test("a conversation the Mac dropped asks for a new review", async () => {
    gate({ ...reviewable, [PREPARE]: apiError("invalid_request", 400) })
    await render()
    expect(alertText()).toBe(MESSAGES_FAILURES.unknownConversation)
  })

  test("an expired session sends the owner to unlock", async () => {
    gate({ [LIST]: json({}, 401) })
    const replace = vi.fn()
    vi.stubGlobal("location", {
      ...window.location,
      replace,
      pathname: "/admin/connectors/messages/review",
      search: "",
    })
    await render(undefined, false)
    await vi.waitFor(() =>
      expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
    )
  })

  test("an expired session at prepare sends the owner to unlock", async () => {
    gate({ ...reviewable, [PREPARE]: json({}, 401) })
    const replace = vi.fn()
    vi.stubGlobal("location", {
      ...window.location,
      replace,
      pathname: "/admin/connectors/messages/review",
      search: "",
    })
    await render(undefined, false)
    await vi.waitFor(() =>
      expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
    )
  })
})
