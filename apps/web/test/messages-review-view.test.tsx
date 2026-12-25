// @vitest-environment happy-dom
import type { GateMessagesAllowlist } from "@eido/schemas"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { MessagesReviewView } from "../components/messages-review-view"
import { OpenThingProvider } from "../components/things/context"
import { onConnectionsChanged } from "@/lib/connections"
import {
  MESSAGES_FAILURES,
  type MessagesDevice,
} from "@/lib/messages-conversations"
import {
  clearMessagesDraft,
  readMessagesDraft,
  reviewMessagesDraft,
  saveMessagesDraft,
} from "@/lib/messages-draft"
import {
  data,
  many,
  now,
  pendingDraft,
  preparedFor,
  ruleDraft,
} from "./fixtures/messages"
import { stubWebAuthnGlobals } from "./push-device"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const LIST = "/api/gate/messages/conversations"
const PREPARE = "/api/gate/messages/conversations/prepare"
const COMPLETE = "/api/gate/messages/conversations/complete"

/** What the picker asks to sign: the edit is already in the reader's order. */
const request = pendingDraft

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
  [LIST]: json(data),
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
  vi.useFakeTimers({ toFake: ["Date"], now })
  stubWebAuthnGlobals()
  stop = onConnectionsChanged(changed)
  saveMessagesDraft(pendingDraft)
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearMessagesDraft()
  stop()
  open.mockClear()
  changed.mockClear()
  vi.useRealTimers()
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
  if (untilPrepared) await prepared()
}

const prepared = () =>
  vi.waitFor(
    async () => {
      await act(settle)
      expect(container.querySelector('[aria-busy="true"]')).toBeNull()
    },
    { timeout: 15_000 }
  )

const button = (name: RegExp) => {
  const found = [...container.querySelectorAll("button")].find((b) =>
    name.test(b.textContent ?? "")
  )
  if (found === undefined) throw new Error(`no button ${String(name)}`)
  return found
}

/** A part of the review by the start of its title: the title and what each row says. */
const part = (title: string) => {
  const section = [...container.querySelectorAll("section")].find((el) =>
    el.querySelector("h3")?.textContent?.startsWith(title)
  )
  return section === undefined
    ? undefined
    : [
        section.querySelector("h3")?.textContent,
        ...[...section.querySelectorAll("li")].map((li) => li.textContent),
      ]
}

const rule = () =>
  container.querySelector('[data-region="messages-rule"]')?.textContent

async function click(target: HTMLElement) {
  await act(async () => {
    target.click()
    await settle()
  })
}

const status = () =>
  container.querySelector('section[aria-label="Confirm"] [role="status"]')
    ?.textContent ?? ""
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

  test("shows every row that opens and closes by name and handle, and folds what stays", async () => {
    gate(reviewable)
    await render()
    expect(rule()).toBe("eido reads only the ones you picked.")
    expect(part("Opens")).toEqual([
      "Opens 2",
      "Trip planningAna Lima +15555550102, +15555550103iMessage · Yesterday",
      "sample@example.invalidiMessage · No activity",
    ])
    expect(part("Closes")).toEqual([
      "Closes 1",
      "friend@example.invalidiMessage · Mon",
    ])
    expect(container.textContent).not.toContain("Sam Rivera")
    await click(button(/^Stays 1$/))
    expect(container.textContent).toContain(
      "Sam Rivera+15555550101iMessage · Today 9:14 AM"
    )
  })

  test("with the rule, shows exactly the people it opens now, and whom it leaves out", async () => {
    saveMessagesDraft(ruleDraft)
    gate({ ...reviewable, [PREPARE]: json(preparedFor(ruleDraft)) })
    await render()
    expect(rule()).toBe(
      "eido reads everyone you have written to or write to later, except friend@example.invalid, and only the groups you pick. An exception covers one number or address, not the person's others."
    )
    expect(part("Opens")).toEqual([
      "Opens 3",
      "Trip planningAna Lima +15555550102, +15555550103iMessage · Yesterday",
      "Sam Rivera+15555550105SMS · Sep 3",
      "sample@example.invalidiMessage · No activity",
    ])
    expect(part("Closes")).toEqual([
      "Closes 1",
      "friend@example.invalidiMessage · Mon",
    ])
    expect(button(/^Not opened by the rule 1$/)).toBeDefined()
  })

  test("a chat that arrived since the edit is in the review when the rule opens it", async () => {
    saveMessagesDraft({ conversations: [], everyoneWrittenTo: true })
    const added = many(1).conversations
    gate({
      [LIST]: json({
        ...data,
        conversations: [...added, ...data.conversations],
      }),
      [PREPARE]: json(
        preparedFor({ conversations: [], everyoneWrittenTo: true })
      ),
    })
    await render()
    expect(part("Opens")?.[1]).toBe(
      "friend0@example.invalidiMessage · No activity"
    )
  })

  test("a thousand people are all there, and the limit is said", async () => {
    const everyone = { conversations: [], everyoneWrittenTo: true as const }
    saveMessagesDraft(everyone)
    gate({
      [LIST]: json(many(2000)),
      [PREPARE]: json(preparedFor(everyone)),
    })
    await render()
    const shown = part("Opens")
    expect(shown?.[0]).toBe("Opens 1000")
    expect(shown).toHaveLength(1001)
    expect(shown?.at(-1)).toContain("friend999@example.invalid")
    expect(
      container.querySelector('[data-region="messages-limit"]')?.textContent
    ).toContain("1,000 chats at most")
  }, 30_000)

  test("open chats that Messages does not list now are counted, whether they close or stay", async () => {
    saveMessagesDraft({ conversations: ["chat-sam", "away"] })
    const allowlist = {
      conversations: ["chat-sam", "away", "gone", "gone-too"],
    }
    const asked = { conversations: ["chat-sam", "away"] }
    gate({
      [LIST]: json({ ...data, allowlist }),
      [PREPARE]: json(preparedFor(asked)),
    })
    await render()
    expect(part("Closes")).toEqual(["Closes 2"])
    expect(container.textContent).toContain("2 chats are not in Messages now.")
    await click(button(/^Stays 2$/))
    expect(container.textContent).toContain("1 chat is not in Messages now.")
  })

  test("says beside Sign that nothing changes before", async () => {
    gate(reviewable)
    await render()
    expect(status()).toBe("Nothing changes until you sign.")
  })

  test("without a kept list it says so, asks the gate nothing and leads to the picker", async () => {
    clearMessagesDraft()
    const calls = gate(reviewable)
    await render()
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "There is no change to review."
    )
    expect(calls).toEqual([])
    await click(button(/^Choose who$/))
    expect(open).toHaveBeenCalledWith("messages", {}, { full: true })
  })

  test("a card that is still open reads the next choice handed to it", async () => {
    gate({
      ...reviewable,
      [PREPARE]: () =>
        Response.json(preparedFor(readMessagesDraft() ?? pendingDraft)),
    })
    await render()
    await click(button(/^Cancel$/))
    await act(async () => {
      reviewMessagesDraft(ruleDraft)
      await settle()
    })
    await prepared()
    expect(rule()).toContain("eido reads everyone you have written to")
  })
})

describe("a choice that opens no more", () => {
  const NARROW = "/api/gate/control/narrow"
  const RULE = {
    conversations: ["chat-trip"],
    everyoneWrittenTo: true as const,
    except: ["chat-friend"],
  }
  const review = async (
    signed: GateMessagesAllowlist,
    next: GateMessagesAllowlist,
    narrow?: () => Response
  ) => {
    saveMessagesDraft(next)
    const calls = gate({
      [LIST]: json({ ...data, allowlist: signed }),
      [PREPARE]: json(preparedFor(next)),
      ...(narrow === undefined ? {} : { [NARROW]: narrow }),
    })
    const { device } = prompt()
    const asked = vi.spyOn(device, "getCredential")
    await render(device)
    return { calls, asked }
  }

  test("is saved on a tap, whole, with no challenge and no passkey", async () => {
    const next = { conversations: ["chat-sam"] }
    const { calls, asked } = await review(data.allowlist, next, json({}))
    expect(status()).toBe("Nothing more opens, so no passkey is needed.")
    expect(
      container.querySelector('[data-region="messages-challenge"]')
    ).toBeNull()
    await click(button(/^Save$/))
    expect(calls.at(-1)).toEqual({
      url: NARROW,
      body: { target: "messages-conversations", value: next },
    })
    expect(status()).toBe("Your choice is in use.")
    expect(asked).not.toHaveBeenCalled()
    expect(readMessagesDraft()).toBeUndefined()
    expect(changed).toHaveBeenCalledOnce()
  })

  test.each<[string, GateMessagesAllowlist, GateMessagesAllowlist, RegExp]>([
    [
      "one more exception to the rule",
      RULE,
      { ...RULE, except: ["chat-friend", "chat-sample"] },
      /^Save$/,
    ],
    [
      "the rule taken off, its picks kept",
      RULE,
      { conversations: ["chat-trip"] },
      /^Save$/,
    ],
    [
      "one exception fewer",
      RULE,
      { conversations: ["chat-trip"], everyoneWrittenTo: true },
      /^Sign with passkey$/,
    ],
    [
      "the rule turned on, though it opens nobody new today",
      { conversations: ["chat-sam", "chat-friend", "chat-sam-work"] },
      {
        conversations: ["chat-sam", "chat-friend", "chat-sam-work"],
        everyoneWrittenTo: true,
        except: ["chat-code", "chat-sample"],
      },
      /^Sign with passkey$/,
    ],
    [
      "someone the rule opens picked as well",
      RULE,
      { ...RULE, conversations: ["chat-sam", "chat-trip"] },
      /^Sign with passkey$/,
    ],
  ])("%s", async (_name, signed, next, confirm) => {
    await review(signed, next)
    expect(button(confirm).disabled).toBe(false)
  })

  test("does not claim that nothing opens when a full list lets in the next one", async () => {
    const everyone = { conversations: [], everyoneWrittenTo: true as const }
    const picked = { ...everyone, conversations: ["chat-1000"] }
    saveMessagesDraft(everyone)
    gate({
      [LIST]: json({ ...many(1001), allowlist: picked }),
      [PREPARE]: json(preparedFor(everyone)),
    })
    await render()
    expect(part("Opens")?.[0]).toBe("Opens 1")
    expect(status()).toBe("No passkey is needed.")
  }, 30_000)

  test("is signed after all when the gate says it opens something, next to what is in force now", async () => {
    const next = { conversations: ["chat-sam"] }
    await review(data.allowlist, next, apiError("opens_access", 409))
    expect(part("Opens")).toBeUndefined()
    // Another screen closed Sam meanwhile.
    const calls = gate({
      [LIST]: json({ ...data, allowlist: { conversations: [] } }),
      [PREPARE]: json(preparedFor(next)),
      [NARROW]: apiError("opens_access", 409),
    })
    await click(button(/^Save$/))
    await prepared()
    expect(calls.map(({ url }) => url)).toEqual([NARROW, LIST, PREPARE])
    expect(part("Opens")?.[0]).toBe("Opens 1")
    expect(button(/^Sign with passkey$/).disabled).toBe(false)
    expect(status()).toBe("Nothing changes until you sign.")
    expect(readMessagesDraft()).toEqual(next)
  })

  test("says when the gate did not answer, and keeps the edit", async () => {
    const next = { conversations: ["chat-sam"] }
    await review(data.allowlist, next)
    await click(button(/^Save$/))
    expect(alertText()).toContain("No answer from your Mac. Nothing changed.")
    expect(readMessagesDraft()).toEqual(next)
  })
})

describe("signing", () => {
  test("Sign waits for the passkey, then stores the list and clears the kept one", async () => {
    const calls = gate({ ...reviewable, [COMPLETE]: json({ saved: true }) })
    const { device, approve } = prompt()
    await render(device)
    await click(button(/Sign with/))
    expect(status()).toContain("Waiting for your passkey…")
    expect(button(/Waiting for/).disabled).toBe(true)
    expect(button(/Waiting for/).getAttribute("aria-busy")).toBe("true")
    await sign(approve)
    await vi.waitFor(async () => {
      await act(settle)
      expect(status()).toBe("Your choice is in use.")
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

  test("a refused signature says nothing changed and prepares the choice again to sign", async () => {
    const calls = gate({
      ...reviewable,
      [COMPLETE]: apiError("already_decided", 409),
    })
    const { device, approve } = prompt()
    await render(device)
    await click(button(/Sign with/))
    await sign(approve)
    await vi.waitFor(async () => {
      await act(settle)
      expect(alertText()).toBe(
        "The passkey was not accepted. Nothing changed. Sign again."
      )
    })
    expect(button(/Sign with/).disabled).toBe(false)
    expect(calls.map(({ url }) => url)).toEqual([
      LIST,
      PREPARE,
      COMPLETE,
      LIST,
      PREPARE,
    ])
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
      pathname: "/",
      search: "?open=messages-review",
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
      [PREPARE]: json(preparedFor({ conversations: ["chat-sam"] })),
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
      pathname: "/",
      search: "?open=messages-review",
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
      pathname: "/",
      search: "?open=messages-review",
    })
    await render(undefined, false)
    await vi.waitFor(() =>
      expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
    )
  })
})
