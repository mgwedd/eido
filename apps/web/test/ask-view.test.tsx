// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { CoreApiAskResponse, CoreApiConversationGet } from "@eido/schemas"
import { AskView } from "../components/ask-view"
import { ReachabilityProvider } from "../components/reachability"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"
import {
  answered,
  chatReply,
  folderAnswered,
  noMatch,
  refused,
  proposedFolders,
  settingsAnswered,
  turnedOff,
  turnedOn,
  turnOnAnswered,
} from "./fixtures/ask"
import { clearUserCaches } from "../lib/clear-user-caches"
import { readDraft } from "../lib/file-roots-draft"
import { readTextDraft } from "../lib/text-draft"
import { askedWith, NOT_ANSWERED, withAskThreads } from "./ask-threads-stub"
import { preparedSettings } from "./owner-gate"

vi.mock("../components/things", () => import("./fake-things"))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
let container: HTMLElement
let root: Root
let mounted = true
beforeEach(() => {
  // Tests that send questions replace this with their own stub; opening the page only lists threads.
  vi.stubGlobal(
    "fetch",
    withAskThreads(() => Promise.reject(new Error("unexpected fetch")))
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  mounted = true
})
afterEach(() => {
  if (mounted) act(() => root.unmount())
  container.remove()
  clearUserCaches()
  vi.unstubAllGlobals()
})
async function flush(action: () => void) {
  await act(() => Promise.resolve().then(action))
}
/** Ask's own requests go to `fetcher`; the citation signal reads answer as clean mail. */
function stubFetch(fetcher: typeof fetch) {
  vi.stubGlobal(
    "fetch",
    withAskThreads((input: RequestInfo | URL, init?: RequestInit) =>
      (typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
      ).startsWith("/api/core/mail/")
        ? Promise.resolve(Response.json({ signals: [] }))
        : fetcher(input, init)
    )
  )
}
async function render() {
  await flush(() => {
    root.render(<AskView />)
  })
}
async function fill(question = "Find invoice") {
  const input = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!input) throw new Error("Question input missing")
  await flush(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(input, question)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  return input
}
async function send(twice = false) {
  await flush(() => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    if (twice)
      container
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        )
  })
}
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === text
  )
  if (!button) throw new Error(`Button missing: ${text}`)
  await flush(() => {
    button.click()
  })
}

test("the chat opens with a working box and no samples or suggestions", async () => {
  await render()
  expect(container.querySelector("h1")?.textContent).toBe("eido")
  expect(
    container.querySelector('button[type="submit"]')?.hasAttribute("disabled")
  ).toBe(true)
  expect(container.querySelector("article")).toBeNull()
  expect(
    container.querySelector('[aria-label="Follow-up proposals"]')
  ).toBeNull()
})

test("the mobile form follows keyboard viewport resizing and removes listeners on exit", async () => {
  class Viewport extends EventTarget {
    height = window.innerHeight
    offsetTop = 0
  }
  const viewport = new Viewport()
  const remove = vi.spyOn(viewport, "removeEventListener")
  vi.stubGlobal("visualViewport", viewport)
  await render()
  expect(
    container
      .querySelector("form")
      ?.style.getPropertyValue("--ask-keyboard-inset")
  ).toBe("0px")
  await flush(() => {
    viewport.height = window.innerHeight - 300
    viewport.dispatchEvent(new Event("resize"))
  })
  expect(
    container
      .querySelector("form")
      ?.style.getPropertyValue("--ask-keyboard-inset")
  ).toBe("300px")
  await flush(() => {
    viewport.offsetTop = 30
    viewport.dispatchEvent(new Event("scroll"))
  })
  expect(
    container
      .querySelector("form")
      ?.style.getPropertyValue("--ask-keyboard-inset")
  ).toBe("270px")
  act(() => root.unmount())
  mounted = false
  expect(remove.mock.calls.map((call) => call[0])).toEqual(["resize", "scroll"])
})

test("a checked citation names its source and opens no link, unknown tags remain text, counts use metadata", async () => {
  stubFetch(() =>
    Promise.resolve(
      Response.json({
        ...answered,
        answer: 'Paid [M1], unknown [M99]. <img src=x onerror="alert(1)">',
      })
    )
  )
  await render()
  await fill()
  await send()
  expect(container.querySelector("article")?.textContent).toContain("[M99]")
  expect(container.querySelectorAll('[aria-label="Source M1"]')).toHaveLength(2)
  expect(container.querySelector('[aria-label="Source M99"]')).toBeNull()
  expect(container.querySelector("article a")).toBeNull()
  expect(container.querySelector("img")).toBeNull()
  // The counts are one press behind the line that says how much was read.
  expect(container.querySelectorAll("dd")).toHaveLength(0)
  await click("read 1 of 12 matching messages in full")
  expect(
    [...container.querySelectorAll("dd")].map((node) => node.textContent)
  ).toEqual(["12", "1,284", "1"])
  expect(
    container.querySelector('[aria-label="Where these counts come from"]')
  ).not.toBeNull()
  expect(container.textContent).not.toContain("Found verbatim")
  expect(container.querySelector<HTMLTextAreaElement>("#ask-question")).toBe(
    document.activeElement
  )
})

test.each([noMatch, refused])(
  "$status suppresses stale proposals, but retains coverage",
  async (result) => {
    stubFetch(() =>
      Promise.resolve(
        Response.json({ ...result, followUps: answered.followUps })
      )
    )
    await render()
    await fill()
    await send()
    expect(
      container.querySelector('[aria-label="Follow-up proposals"]')
    ).toBeNull()
    expect(container.textContent).toContain(
      "read 0 of 0 matching messages in full"
    )
    expect(
      container.querySelector('[aria-label="Where these counts come from"]')
    ).toBeNull()
    if (result.status === "refused")
      expect(container.textContent).toContain(
        "The matching message exceeds the context budget."
      )
  }
)

test("a running question is locked against duplicate submits and aborts on unmount", async () => {
  let requestSignal: AbortSignal | null | undefined
  const fetcher = vi.fn<typeof fetch>((_url, init) => {
    requestSignal = init?.signal
    return new Promise<Response>(() => {})
  })
  stubFetch(fetcher)
  await render()
  const input = await fill()
  act(() => input.focus())
  await send(true)
  expect(fetcher).toHaveBeenCalledTimes(1)
  // Locked, not off: turned off, it would drop the keyboard onto the page.
  expect([input.readOnly, input.disabled]).toEqual([true, false])
  expect(document.activeElement).toBe(input)
  expect(
    container.querySelector('[role="log"] [role="status"]')?.textContent
  ).toBe("Thinking…")
  act(() => root.unmount())
  mounted = false
  expect(requestSignal?.aborted).toBe(true)
})

/** A core stream the test feeds by hand: `send` writes an event, `end` closes it, `fail` breaks it. */
function fakeCoreStream() {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started
    },
  })
  return {
    response: new Response(body, {
      headers: { "content-type": "text/event-stream" },
    }),
    send(event: string, data: unknown) {
      controller?.enqueue(
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      )
    },
    end() {
      controller?.close()
    },
  }
}
const answerSoFar = () =>
  container.querySelector('[aria-label="eido\'s answer so far"]')?.textContent

test(
  "streamed text grows as it arrives, then the checked answer replaces it",
  async () => {
    const core = fakeCoreStream()
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(core.response))
    stubFetch(fetcher)
    await render()
    await fill()
    await send()
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("accept")).toBe(
      "text/event-stream"
    )
    expect(
      container
        .querySelector('[role="log"] [data-status="running"]')
        ?.textContent?.trim()
    ).toBe("Thinking…")
    await flush(() => core.send("delta", { text: "The invoice " }))
    await waitUntil(
      () => answerSoFar() === "The invoice ",
      "the first streamed text never appeared"
    )
    await flush(() => core.send("delta", { text: "was paid." }))
    await waitUntil(
      () => answerSoFar() === "The invoice was paid.",
      "the next streamed text never appeared"
    )
    expect(container.querySelector("article")).toBeNull()
    await flush(() => {
      core.send("final", {
        ...answered,
        answer: "A different, checked answer.",
        citations: [],
      })
      core.end()
    })
    await waitUntil(
      () => container.querySelector("article") !== null,
      "the final answer never replaced the stream"
    )
    expect(answerSoFar()).toBeUndefined()
    expect(container.querySelector("article")?.textContent).toContain(
      "A different, checked answer."
    )
    expect(container.textContent).not.toContain("The invoice was paid.")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a stream core ends with an error shows the error and drops the text it had shown",
  async () => {
    const core = fakeCoreStream()
    stubFetch(() => Promise.resolve(core.response))
    await render()
    await fill()
    await send()
    await flush(() => core.send("delta", { text: "The invoice " }))
    await waitUntil(
      () => answerSoFar() === "The invoice ",
      "the streamed text never appeared"
    )
    await flush(() =>
      core.send("error", {
        error: { code: "busy", message: "ask is temporarily unavailable" },
      })
    )
    await waitUntil(
      () => container.querySelector('[role="alert"]') !== null,
      "the failed stream never showed an error"
    )
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The AI model is not answering. Check the Mac."
    )
    expect(answerSoFar()).toBeUndefined()
    expect(container.textContent).not.toContain("The invoice")
    expect(container.querySelector("article")).toBeNull()
  },
  WAITING_TEST_TIMEOUT_MS
)

test("retry resends the failed question; a later failure keeps the earlier turn and drops its follow-ups", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(answered))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
  stubFetch(fetcher)
  await render()
  const input = await fill()
  await send()
  expect(input.value).toBe("")
  expect(
    container.querySelector('[aria-label="Your question"]')?.textContent
  ).toBe("Find invoice")
  expect(input).toBe(document.activeElement)
  await click("Retry")
  expect(container.querySelector("article")?.textContent).toContain(
    "The invoice was paid"
  )
  await fill("Different question")
  await send()
  expect(
    [...container.querySelectorAll('[aria-label="Your question"]')].map(
      (bubble) => bubble.textContent
    )
  ).toEqual(["Find invoice", "Different question"])
  expect(container.querySelectorAll("article")).toHaveLength(1)
  expect(
    container.querySelector('[aria-label="Follow-up proposals"]')
  ).toBeNull()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "eido couldn't answer this."
  )
  expect(fetcher.mock.calls.map((call) => askedWith(call[1]))).toEqual([
    { question: "Find invoice" },
    { question: "Find invoice" },
    { question: "Different question" },
  ])
})

test.each([
  ["approval", "/?open=waiting", "Waiting for you"],
  ["auto", "/?open=done", "What eido did"],
])(
  "a %s proposal links to its returned tier without claiming execution",
  async (tier, href, link) => {
    const fetcher = vi.fn<typeof fetch>((url) =>
      Promise.resolve(
        Response.json(
          url === "/api/core/ask"
            ? answered
            : {
                id: "intent-1",
                tier,
                state: tier === "auto" ? "executed" : "pending",
              }
        )
      )
    )
    stubFetch(fetcher)
    await render()
    await fill()
    await send()
    await click("Archive matching emails")
    const section = container.querySelector(
      '[aria-label="Follow-up proposals"]'
    )
    expect(section?.textContent).toContain("Proposed")
    expect(section?.querySelector("a")?.getAttribute("href")).toBe(href)
    expect(section?.querySelector("a")?.textContent).toBe(link)
    expect(section?.querySelector("button")).toBeNull()
    expect(section?.textContent).not.toMatch(/done|executed|completed|undo/i)
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      "/api/core/ask",
      "/api/core/intents",
    ])
  }
)

test("pending proposals lock every control and cannot be submitted twice", async () => {
  let complete: (response: Response) => void = () => {
    throw new Error("No pending proposal")
  }
  const fetcher = vi.fn<typeof fetch>((url) =>
    url === "/api/core/ask"
      ? Promise.resolve(Response.json(answered))
      : new Promise<Response>((resolve) => {
          complete = resolve
        })
  )
  stubFetch(fetcher)
  await render()
  await fill()
  await send()
  const button = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Archive matching emails"
  )
  if (!button) throw new Error("Proposal button missing")
  await flush(() => {
    button.click()
    button.click()
  })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(button.disabled).toBe(true)
  expect(
    container.querySelector<HTMLTextAreaElement>("#ask-question")?.readOnly
  ).toBe(true)
  expect(container.textContent).toContain("Proposing…")
  await flush(() => {
    complete(Response.json({ id: "p", tier: "approval", state: "pending" }))
  })
  expect(
    container.querySelector<HTMLTextAreaElement>("#ask-question")?.readOnly
  ).toBe(false)
  expect(
    container.querySelector('[aria-label="Follow-up proposals"]')?.textContent
  ).toContain("Proposed")
})

test("a failed proposal stays visible and does not report success", async () => {
  const fetcher = vi.fn<typeof fetch>((url) =>
    Promise.resolve(
      url === "/api/core/ask"
        ? Response.json(answered)
        : new Response(null, { status: 403 })
    )
  )
  stubFetch(fetcher)
  await render()
  await fill()
  await send()
  await click("Archive matching emails")
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Not sure this went through. Check before you ask again."
  )
  expect(
    container
      .querySelector('[aria-label="Follow-up proposals"] a')
      ?.getAttribute("href")
  ).toBe("/?open=done")
  const button = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Archive matching emails"
  )
  expect(button?.disabled).toBe(true)
  await click("Archive matching emails")
  expect(fetcher).toHaveBeenCalledTimes(2)
})

async function keydown(input: HTMLTextAreaElement, init: KeyboardEventInit) {
  await flush(() => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
    )
  })
}

test("Cmd+Enter in the field sends the question", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json(answered))
  stubFetch(fetcher)
  await render()
  const input = await fill()
  await keydown(input, { key: "Enter", metaKey: true })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(container.querySelector("article")?.textContent).toContain(
    "The invoice was paid"
  )
})

test("Ctrl+Enter sends too, and a bare letter does not", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json(answered))
  stubFetch(fetcher)
  await render()
  const input = await fill()
  await keydown(input, { key: "a" })
  expect(fetcher).not.toHaveBeenCalled()
  await keydown(input, { key: "Enter", ctrlKey: true })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

test("Enter sends; Shift+Enter and an Enter that picks a word while composing do not", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json(answered))
  stubFetch(fetcher)
  await render()
  const input = await fill()
  await keydown(input, { key: "Enter", shiftKey: true })
  await keydown(input, { key: "Enter", isComposing: true })
  expect(fetcher).not.toHaveBeenCalled()
  await keydown(input, { key: "Enter" })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

const sourceRows = () => [
  ...container.querySelectorAll<HTMLLIElement>('[aria-label="Sources"] li'),
]

test("pressing a citation moves to its source, and opens the list first when it is closed", async () => {
  stubFetch(() =>
    Promise.resolve(
      Response.json({
        ...answered,
        answer: "Paid [M1], then filed [F1].",
        citations: [
          ...answered.citations,
          {
            ...answered.citations[0],
            tag: "F1",
            documentId: "b".repeat(64),
            title: "receipts.pdf",
          },
        ],
      })
    )
  )
  await render()
  await fill()
  await send()
  await click("F1")
  expect(document.activeElement).toBe(sourceRows()[1])
  await click("Used 2 sources")
  expect(sourceRows()).toHaveLength(0)
  await click("M1")
  expect(sourceRows()).toHaveLength(2)
  expect(document.activeElement).toBe(sourceRows()[0])
  expect(document.activeElement?.textContent).toContain(
    "Invoice from Ada Quill"
  )
})

test("a closed source list still says how many sources carry a warning", async () => {
  stubFetch(() =>
    Promise.resolve(
      Response.json({
        ...answered,
        citations: [
          ...answered.citations,
          {
            ...answered.citations[0],
            tag: "M2",
            documentId: "b".repeat(64),
            injectionSuspected: true,
            injectionReasons: ["fence-tag"],
          },
        ],
      })
    )
  )
  await render()
  await fill()
  await send()
  await click("Used 2 sources1 flagged")
  expect(sourceRows()).toHaveLength(0)
  expect(
    container.querySelector('[aria-label="Sources"]')?.textContent
  ).toContain("1 flagged")
})

test("Cmd+Enter with an empty field sends nothing", async () => {
  const fetcher = vi.fn()
  stubFetch(fetcher)
  await render()
  const input = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!input) throw new Error("Question input missing")
  await keydown(input, { key: "Enter", metaKey: true })
  expect(fetcher).not.toHaveBeenCalled()
})

test(
  "a tool-limit card signs the proposed table with the passkey, and a re-pin card links to Connections",
  async () => {
    const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
    const { settings: table, ...prepared } = preparedSettings(
      "settings-tools",
      turnedOn
    )
    const twoCards = [
      ...(turnOnAnswered.proposals ?? []),
      ...(settingsAnswered.proposals ?? []).slice(1),
    ]
    let inForce = turnedOff
    const fetcher = vi.fn<typeof fetch>((url) =>
      Promise.resolve(
        Response.json(
          url === "/api/core/ask"
            ? { ...settingsAnswered, proposals: twoCards }
            : url === "/api/gate/permissions/tools/prepare"
              ? { ...prepared, table }
              : url === "/api/gate/permissions/tools"
                ? inForce
                : { saved: true }
        )
      )
    )
    stubFetch(fetcher)
    await render()
    await fill("Turn on the settings_read tool")
    await send()
    const cards = () =>
      container.querySelector('[aria-label="Settings proposals"]')
    await waitUntil(
      () => cards()?.querySelector("button") !== null,
      "the card never offered the passkey"
    )
    expect(cards()?.querySelector("a")?.getAttribute("href")).toMatch(
      /^\/\?open=connections&connector=.+/
    )
    // Read off the list to sign and the one in force, not off what core says of them.
    expect(cards()?.textContent).toContain(
      "settings_read: off to on, no approval"
    )
    await click("Sign with passkey")
    await waitUntil(
      () =>
        cards()?.querySelector('[role="status"]')?.textContent ===
        "Signed and saved.",
      "the card never said it was saved"
    )
    expect(get).toHaveBeenCalledTimes(1)
    expect(cards()?.querySelectorAll("button")).toHaveLength(0)
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      "/api/core/ask",
      "/api/gate/permissions/tools",
      "/api/gate/permissions/tools",
      "/api/gate/permissions/tools/prepare",
      "/api/gate/permissions/tools/complete",
    ])
    // Asked again, the same proposal is over a list that is no longer in force.
    inForce = turnedOn
    await fill("Turn on the settings_read tool")
    await send()
    await waitUntil(
      () =>
        cards()?.querySelector('[role="alert"]')?.textContent ===
        "This setting changed since. Ask again.",
      "the card never said that it is out of date"
    )
    expect(cards()?.querySelectorAll("button")).toHaveLength(0)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a tool-limit card that only turns a tool off is a tap, and stays done",
  async () => {
    const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
    const fetcher = vi.fn<typeof fetch>((url) =>
      Promise.resolve(
        Response.json(
          url === "/api/core/ask"
            ? settingsAnswered
            : url === "/api/gate/permissions/tools"
              ? { tools: [] }
              : {}
        )
      )
    )
    stubFetch(fetcher)
    await render()
    await fill("Turn off the settings_read tool")
    await send()
    const cards = () =>
      container.querySelector('[aria-label="Settings proposals"]')
    await waitUntil(
      () => cards()?.querySelector("button")?.textContent === "Turn off",
      "the card never offered the tap"
    )
    await click("Turn off")
    await waitUntil(
      () => cards()?.querySelector('[role="status"]')?.textContent === "Done.",
      "the card never said it was done"
    )
    expect(get).not.toHaveBeenCalled()
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      "/api/core/ask",
      "/api/gate/permissions/tools",
      "/api/gate/permissions/tools",
      "/api/gate/control/narrow",
    ])
    expect(cards()?.querySelectorAll("button")).toHaveLength(0)
  },
  WAITING_TEST_TIMEOUT_MS
)

test("a folder card hands its list to the review page, and signs nothing here", async () => {
  const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
  const fetcher = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json(folderAnswered))
  )
  stubFetch(fetcher)
  await render()
  await fill("Allow the projects folder")
  await send()
  const cards = container.querySelector('[aria-label="Settings proposals"]')
  const link = cards?.querySelector("a")
  expect(link?.getAttribute("href")).toBe(
    "/?open=folders-review&list=edited&full=1"
  )
  expect(link?.textContent).toBe("Review and sign")
  expect(cards?.querySelectorAll("button")).toHaveLength(0)
  link?.addEventListener("click", (event) => {
    event.preventDefault()
  })
  await act(async () => {
    link?.click()
    await Promise.resolve()
  })
  expect(readDraft()).toEqual(proposedFolders)
  expect(get).not.toHaveBeenCalled()
  expect(fetcher.mock.calls.map((call) => call[0])).toEqual(["/api/core/ask"])
})

test("a chat reply is a plain answer: no sources, no coverage, no counted figures", async () => {
  stubFetch(() => Promise.resolve(Response.json(chatReply)))
  await render()
  await fill("Thanks")
  await send()
  const reply = container.querySelector("article")
  expect(reply?.textContent).toBe(chatReply.answer)
  expect(container.textContent).not.toContain("Sources")
  expect(container.textContent).not.toContain("matching messages")
})

const writtenBy = () =>
  [...container.querySelectorAll("p")]
    .map((line) => line.textContent)
    .find((line) => /for this answer|was sent|Written on your Mac/.test(line))

test("an answer from a model outside eido says who read how much", async () => {
  const read = (items: number): CoreApiAskResponse => ({
    ...answered,
    readBy: { party: "anthropic", items, model: "example-large-1" },
  })
  stubFetch(
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(read(3)))
      .mockResolvedValueOnce(Response.json(read(1)))
      .mockResolvedValueOnce(
        Response.json({ ...answered, readBy: { party: "new-one", items: 2 } })
      )
  )
  await render()
  await fill("Find invoice")
  await send()
  expect(writtenBy()).toBe("Anthropic read 3 items for this answer.")
  await flush(() => {
    container
      .querySelector<HTMLElement>('[aria-label="Which model wrote this"]')
      ?.click()
  })
  expect(document.body.textContent).toContain("It was example-large-1.")
  act(() => root.render(null))
  await render()
  await fill("Find invoice")
  await send()
  expect(writtenBy()).toBe("Anthropic read 1 item for this answer.")
  act(() => root.render(null))
  await render()
  await fill("Find invoice")
  await send()
  // One this version has no name for is still said.
  expect(writtenBy()).toBe("new-one read 2 items for this answer.")
})

test("an AI that was sent items for an answer it did not write is named, never as written on the Mac alone", async () => {
  const lumo = { party: "lumo", items: 2 }
  stubFetch(
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          ...answered,
          alsoAsked: [{ party: "openai", items: 3 }],
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          ...answered,
          readBy: { party: "anthropic", items: 3 },
          alsoAsked: [lumo],
        })
      )
      .mockResolvedValueOnce(Response.json({ ...refused, alsoAsked: [lumo] }))
  )
  const ask = async () => {
    act(() => root.render(null))
    await render()
    await fill("Find invoice")
    await send()
  }
  await ask()
  expect(writtenBy()).toBe(
    "OpenAI was sent 3 items. Your Mac wrote this answer."
  )
  await ask()
  expect(writtenBy()).toBe(
    "Anthropic read 3 items for this answer. Proton Lumo was sent 2 too."
  )
  // Nobody wrote an answer, and the items went out all the same.
  await ask()
  expect(writtenBy()).toBe("Proton Lumo was sent 2 items.")
})

test("an answer from the owner's items says it was written on the Mac, and one that cites none says nothing", async () => {
  stubFetch(
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(answered))
      .mockResolvedValueOnce(Response.json(noMatch))
  )
  await render()
  await fill("Find invoice")
  await send()
  expect(writtenBy()).toBe("Written on your Mac")
  act(() => root.render(null))
  await render()
  await fill("Find late fee")
  await send()
  expect(writtenBy()).toBeUndefined()
})

test.each([
  ["a model outside eido", { readBy: { party: "openai", items: 1 } }],
  ["the model on the Mac", {}],
])(
  "invariant: nothing in words written from the owner's items by %s loads a picture or becomes a link",
  async (_, reader) => {
    const words =
      "![x](https://example.invalid/x.png?q=1) [Pay](https://example.invalid) <img src=https://example.invalid/y.png> https://example.invalid Do it at Recovery (/?open=recovery). [M1]"
    stubFetch(() =>
      Promise.resolve(
        Response.json({
          ...answered,
          answer: words,
          ...reader,
        })
      )
    )
    await render()
    await fill("Find invoice")
    await send()
    const reply = container.querySelector("article")
    expect(reply?.querySelector("p")?.textContent).toBe(
      words.replace("[M1]", "M1")
    )
    expect(reply?.querySelectorAll("a, img, iframe")).toHaveLength(0)
  }
)

test("each turn joins the transcript, oldest first, and the box clears for the next question", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(answered))
    .mockResolvedValueOnce(Response.json(chatReply))
  stubFetch(fetcher)
  await render()
  const input = await fill("Find invoice")
  await send()
  expect(input.value).toBe("")
  await fill("Thanks")
  await send()
  const log = container.querySelector('[role="log"]')
  expect(log?.getAttribute("aria-label")).toBe("Conversation")
  expect(
    [...(log?.querySelectorAll('[aria-label="Your question"]') ?? [])].map(
      (bubble) => bubble.textContent
    )
  ).toEqual(["Find invoice", "Thanks"])
  expect(
    [...(log?.querySelectorAll("article") ?? [])].map((reply) =>
      reply.textContent?.includes(chatReply.answer)
    )
  ).toEqual([false, true])
})

test(
  "Stop keeps the words already on screen, until the whole answer comes after all",
  async () => {
    const core = fakeCoreStream()
    stubFetch((url) =>
      Promise.resolve(
        url === "/api/core/ask"
          ? core.response
          : new Response(null, { status: 204 })
      )
    )
    await render()
    await fill()
    await send()
    await flush(() => core.send("delta", { text: "The invoice " }))
    await waitUntil(
      () => answerSoFar() === "The invoice ",
      "the streamed text never appeared"
    )
    await click("Stop")
    expect(answerSoFar()).toBeUndefined()
    expect(container.textContent).toContain(
      "The invoice Stopped before it was finished."
    )
    expect(container.querySelectorAll("article")).toHaveLength(0)
    await flush(() => {
      core.send("final", { ...answered, answer: "It was paid.", citations: [] })
      core.end()
    })
    await waitUntil(
      () => container.querySelector("article") !== null,
      "the answer never came"
    )
    expect(container.textContent).not.toContain("Stopped before")
    expect(
      container.querySelectorAll('[aria-label="Your question"]')
    ).toHaveLength(1)
  },
  WAITING_TEST_TIMEOUT_MS
)

test("Stop ends the turn, puts the question back in the box and sends no answer", async () => {
  const sent: { url: unknown; body: unknown }[] = []
  const askedBody = (init?: RequestInit): unknown =>
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined
  let requestSignal: AbortSignal | null | undefined
  stubFetch((url, init) => {
    sent.push({ url, body: askedBody(init) })
    if (url === "/api/core/ask/stop")
      return Promise.reject(new TypeError("the connection dropped"))
    requestSignal = init?.signal
    return new Promise<Response>(() => {})
  })
  await render()
  const input = await fill("Find invoice")
  await send()
  expect(input.readOnly).toBe(true)
  vi.useFakeTimers({ toFake: ["setTimeout"] })
  await click("Stop")
  // What had already reached the gate would still be told, for a moment.
  expect(requestSignal?.aborted).toBe(false)
  await flush(() => void vi.advanceTimersByTime(60_000))
  vi.useRealTimers()
  expect(requestSignal?.aborted).toBe(true)
  // A closed connection alone stops nothing in core: the stop names the question.
  const askId: unknown = expect.stringMatching(/^[0-9a-f-]{36}$/)
  expect(sent).toEqual([
    { url: "/api/core/ask", body: { question: "Find invoice", askId } },
    { url: "/api/core/ask/stop", body: { askId } },
  ])
  const [asked, stopped] = sent.map(({ body }) =>
    /"askId":"([^"]+)"/.exec(JSON.stringify(body))?.at(1)
  )
  expect(stopped).toBe(asked)
  expect(input.value).toBe("Find invoice")
  expect(input.readOnly).toBe(false)
  expect(container.querySelector('[aria-label="Your question"]')).toBeNull()
})

test("offline, the question box is off and nothing is sent", async () => {
  const fetcher = vi.fn<typeof fetch>(() =>
    Promise.reject(new TypeError("down"))
  )
  stubFetch(fetcher)
  await flush(() => {
    root.render(
      <ReachabilityProvider>
        <AskView />
      </ReachabilityProvider>
    )
  })
  await waitUntil(
    () => container.textContent?.includes("Can't reach eido.") === true,
    "the offline notice never appeared"
  )
  expect(
    container.querySelector<HTMLTextAreaElement>("#ask-question")?.disabled
  ).toBe(true)
  expect(
    container.querySelector<HTMLButtonElement>('button[type="submit"]')
      ?.disabled
  ).toBe(true)
  expect(fetcher.mock.calls.map((call) => call[0])).toEqual(["/healthz"])
})

test.each([
  ["chat", chatReply, "A chat reply that grew too long. Ask it in parts."],
  ["chat", chatReply, undefined],
  ["search", answered, "The matching message exceeds the context budget."],
  ["search", answered, undefined],
])(
  "a refused %s reply shows its reason, or says to ask about less when it has none (%s)",
  async (_route, base, reason) => {
    stubFetch(() =>
      Promise.resolve(
        Response.json({
          ...base,
          status: "refused",
          answer: "",
          ...(reason === undefined ? {} : { reason }),
        })
      )
    )
    await render()
    await fill("Summarise everything")
    await send()
    const shown = container.querySelector("article")?.textContent ?? ""
    if (reason === undefined)
      expect(shown).toContain(
        "That is more than eido can read at once. Ask about less."
      )
    else expect(shown).toContain(reason)
  }
)

type StoredTurn = CoreApiConversationGet["turns"][number]
const storedTurn = (
  role: "user" | "assistant",
  text: string,
  at = new Date().toISOString()
): StoredTurn => ({
  id: `${role}-${text}-${at}`,
  role,
  text,
  at,
  sources: [],
  digested: false,
})

/**
 * Core with one Main thread the test edits, where every question's connection drops. Returns how
 * many questions were sent.
 */
function dropEveryQuestion(turns: StoredTurn[]): () => number {
  let asked = 0
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith("/api/core/conversations?"))
      return Promise.resolve(
        Response.json({ conversations: [], nextOffset: null })
      )
    if (url === "/api/core/conversations/ask")
      return Promise.resolve(
        Response.json({
          id: "ask",
          conversationId: "ask",
          turns,
          digest: null,
        } satisfies CoreApiConversationGet)
      )
    if (NOT_ANSWERED.has(url))
      return Promise.resolve(new Response(null, { status: 404 }))
    asked += 1
    return Promise.reject(new TypeError("Load failed"))
  })
  return () => asked
}

test("a dropped question whose answer core stored shows it, without asking twice", async () => {
  const turns: StoredTurn[] = []
  const asked = dropEveryQuestion(turns)
  await render()
  turns.push(
    storedTurn("user", "Find invoice"),
    storedTurn("assistant", "It was paid on Friday.")
  )
  await fill()
  await send()
  expect(container.querySelector('[role="log"]')?.textContent).toContain(
    "It was paid on Friday."
  )
  expect(
    container.querySelectorAll('[aria-label="Your question"]')
  ).toHaveLength(1)
  expect(container.textContent).not.toContain("Connection dropped")
  expect(asked()).toBe(1)
  expect(readTextDraft("ask").text).toBe("")
})

test("a dropped question core still works on says so, and Check again finds the answer", async () => {
  const turns: StoredTurn[] = []
  const asked = dropEveryQuestion(turns)
  await render()
  turns.push(storedTurn("user", "Find invoice"))
  await fill()
  await send()
  expect(container.textContent).toContain(
    "Connection dropped. eido is still working on it."
  )
  turns.push(storedTurn("assistant", "It was paid on Friday."))
  await click("Check again")
  expect(container.textContent).toContain("It was paid on Friday.")
  expect(container.textContent).not.toContain("Connection dropped")
  expect(asked()).toBe(1)
})

test("a dropped question core never stored is kept for a reload and can be asked again", async () => {
  const turns = [
    // The same words an hour ago are another question.
    storedTurn(
      "user",
      "Find invoice",
      new Date(Date.now() - 3_600_000).toISOString()
    ),
    storedTurn("assistant", "An old answer."),
  ]
  const asked = dropEveryQuestion(turns)
  await render()
  await fill()
  await send()
  expect(container.textContent).toContain(
    "Connection dropped. eido never got this question."
  )
  expect(readTextDraft("ask").text).toBe("Find invoice")
  const input = await fill("Another thing")
  await click("Ask again")
  expect(asked()).toBe(2)
  expect(input.value).toBe("Another thing")
})

test("a question asked again keeps its name in core, and a new one gets another", async () => {
  const sent: (string | undefined)[] = []
  stubFetch((_url, init) => {
    const body = typeof init?.body === "string" ? init.body : ""
    sent.push(/"askId":"([^"]+)"/.exec(body)?.at(1))
    return Promise.resolve(
      sent.length === 1
        ? new Response(null, { status: 500 })
        : Response.json(answered)
    )
  })
  await render()
  await fill("Add milk to my list")
  await send()
  await click("Retry")
  await fill("Add milk to my list")
  await send()
  const [first, again, other] = sent
  expect(first).toMatch(/^[0-9a-f-]{36}$/)
  expect(again).toBe(first)
  expect(other).toMatch(/^[0-9a-f-]{36}$/)
  expect(other).not.toBe(first)
})

test("a dropped question asked again and dropped again is still looked for from when it was first asked", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    const turns: StoredTurn[] = []
    const asked = dropEveryQuestion(turns)
    await render()
    await fill()
    await send()
    turns.push(storedTurn("user", "Find invoice"))
    vi.setSystemTime(Date.now() + 120_000)
    await click("Ask again")
    expect(asked()).toBe(2)
    expect(container.textContent).toContain(
      "Connection dropped. eido is still working on it."
    )
  } finally {
    vi.useRealTimers()
  }
})

test("an ended session goes to unlock", async () => {
  stubFetch(() => Promise.resolve(new Response(null, { status: 401 })))
  const replace = vi
    .spyOn(window.location, "replace")
    .mockImplementation(() => undefined)
  await render()
  await fill()
  await send()
  expect(replace).toHaveBeenCalledWith(
    expect.stringMatching(/^\/unlock\?next=.*&expired=1$/)
  )
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

test("a question typed and not sent is still in the box after leaving the page; a sent one is not", async () => {
  stubFetch(() => Promise.resolve(Response.json(answered)))
  const leaveAndReturn = async () => {
    act(() => root.unmount())
    root = createRoot(container)
    await render()
    return container.querySelector<HTMLTextAreaElement>("#ask-question")?.value
  }
  await render()
  await fill("When does the lease end?")
  expect(await leaveAndReturn()).toBe("When does the lease end?")
  await send()
  expect(await leaveAndReturn()).toBe("")
})

test("the answer to a dropped question shows by itself while the page is open", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  try {
    const turns: StoredTurn[] = []
    const asked = dropEveryQuestion(turns)
    await render()
    turns.push(storedTurn("user", "Find invoice"))
    await fill()
    await send()
    turns.push(storedTurn("assistant", "It was paid on Friday."))
    await flush(() => vi.advanceTimersByTime(14_999))
    expect(container.textContent).not.toContain("It was paid on Friday.")
    await flush(() => vi.advanceTimersByTime(1))
    expect(container.textContent).toContain("It was paid on Friday.")
    expect(asked()).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

test("a question dropped with the Mac out of reach is looked up when it is back", async () => {
  const turns: StoredTurn[] = []
  dropEveryQuestion(turns)
  const core = globalThis.fetch
  let up = true
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    input === "/healthz"
      ? Promise.resolve(new Response(null, { status: up ? 200 : 502 }))
      : up || input === "/api/core/ask"
        ? core(input, init)
        : Promise.reject(new TypeError("Load failed"))
  )
  await flush(() => {
    root.render(
      <ReachabilityProvider>
        <AskView />
      </ReachabilityProvider>
    )
  })
  await fill()
  await send()
  up = false
  await flush(() => window.dispatchEvent(new Event("offline")))
  expect(container.textContent).toContain(
    "Connection dropped. Can't reach the Mac to look for the answer."
  )
  turns.push(
    storedTurn("user", "Find invoice"),
    storedTurn("assistant", "It was paid on Friday.")
  )
  up = true
  await flush(() => window.dispatchEvent(new Event("online")))
  expect(container.textContent).toContain("It was paid on Friday.")
})
