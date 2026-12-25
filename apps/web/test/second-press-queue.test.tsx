// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { QueueView } from "../components/queue-view"
import { hashPayloadText } from "../lib/approval/canonical"
import { stood } from "./stood"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

// One approval after another, with a second press that began before the next one could be read.

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })

const cancelTodo = (id: string) =>
  JSON.stringify({ args: { id: `todo-${id}` }, kind: "things.cancel_todo" })
const FIELD = JSON.stringify({
  args: {
    extractionId: "42",
    field: "amount",
    value: {
      raw: "CHF 1200.-",
      typed: { amount_minor: 120000, currency: "CHF" },
    },
    source: {
      docSha256: "c".repeat(64),
      start: 28,
      end: 40,
      page: 1,
      line: 2,
    },
    confidence: 0.71,
    threshold: 0.8,
    documentTitle: "Invoice #1042",
    contextSources: ["page 1 footer"],
  },
  kind: "confirm.field",
})

let root: Root
let box: HTMLElement
/** What was approved, or confirmed as a fact, in order. */
let decided: string[]
let reads: string[]

/** `flagged` is one whose text tried to give orders: the owner has to read it alone. */
async function open(
  ids: readonly string[],
  { flagged, fields = [] }: { flagged?: string; fields?: string[] } = {}
) {
  // Its own list: an answer that comes late, after the test, is not counted in the next one.
  const own: string[] = []
  decided = own
  reads = []
  const kindOf = (id: string) =>
    fields.includes(id) ? "confirm.field" : "things.cancel_todo"
  const injection =
    flagged === undefined ? {} : { injection: { reasons: ["fence-tag"] } }
  const gone = new Set<string>()
  const decide = (id: string) => {
    own.push(id)
    gone.add(id)
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const id = url.split("/").at(-2) ?? ""
      const answer = async (): Promise<Response> => {
        if (url.endsWith("/approvals"))
          return Response.json({
            intents: ids
              .filter((at) => !gone.has(at))
              .map((at) => ({
                id: at,
                kind: kindOf(at),
                tier: "approval",
                state: "pending",
                origin: "reactive",
                createdAt: "2026-10-17T10:00:00.000Z",
                title: `To-do ${at}`,
                ...(at === flagged ? { ...injection, alone: true } : {}),
              })),
          })
        if (url.endsWith("/nonce")) {
          reads.push(id)
          const payload =
            kindOf(id) === "confirm.field" ? FIELD : cancelTodo(id)
          return Response.json({
            intentId: id,
            kind: kindOf(id),
            party: "eido",
            origin: "reactive",
            state: "pending",
            payload,
            payloadHash: await hashPayloadText(payload),
            nonce: "n".repeat(43),
            documentIds: [],
            confirm: "tap",
            ...(id === flagged ? injection : {}),
          })
        }
        if (url.endsWith("/tap")) {
          decide(id)
          return Response.json({
            intentId: id,
            state: "approved",
            nudge: false,
            execution: "executed",
          })
        }
        if (url.includes("/confirm")) decide("field")
        return new Response(null, { status: 404 })
      }
      return answer()
    })
  )
  box = document.createElement("div")
  document.body.append(box)
  root = createRoot(box)
  act(() => root.render(<QueueView size="full" />))
  await waitUntil(() => approve()?.disabled === false, "nothing to approve")
}
afterEach(() => {
  act(() => root.unmount())
  box.remove()
  vi.unstubAllGlobals()
})

const approve = () =>
  box.querySelector<HTMLButtonElement>("article button[data-strength]")
const tick = (ms = 5) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)))
const button = (label: string) =>
  [...box.querySelectorAll("button")].find((b) =>
    b.textContent.startsWith(label)
  )
const key = (name: string, repeat = false) =>
  act(() => {
    ;(document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", {
        key: name,
        repeat,
        bubbles: true,
        cancelable: true,
      })
    )
  })
const click = () => act(() => approve()?.click())
const pointer = (type: string, at: Element | null, x = 0) =>
  act(() => {
    at?.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        pointerType: "touch",
        clientX: x,
        buttons: type === "pointerup" ? 0 : 1,
      })
    )
  })
const inHand = () => act(() => box.querySelector("article")?.focus())
/** Presses again and again for most of the second in which the next one cannot be read yet. */
async function hammer(press: () => void) {
  const until = performance.now() + 700
  while (performance.now() < until) {
    press()
    await tick()
  }
}
/** Waits for a press to count: the answer to it takes a busy machine more than a moment. */
async function nowDecided(ids: readonly string[]) {
  await waitUntil(
    () => decided.length >= ids.length,
    `never decided: ${ids.join()}`
  )
  expect(decided).toEqual(ids)
}
const nextIsUp = (id: string) =>
  waitUntil(
    () => box.querySelector(`#card-${id} dl`) !== null,
    `${id} never came up`
  )

describe("the next change", () => {
  test.each([
    ["the button", () => click()],
    ["the key", () => key("a")],
  ])("is not approved by more presses of %s", async (_, press) => {
    await open(["a", "b", "c"], { flagged: "b" })
    inHand()
    press()
    await nextIsUp("b")
    await hammer(press)
    expect(decided).toEqual(["a"])
    // The button stands there meanwhile, off, and nothing is said about it.
    expect(approve()?.textContent).toBe("Cancel to-do")
    expect(approve()?.disabled).toBe(true)
    await stood()
    press()
    await nowDecided(["a", "b"])
  })

  test("is not confirmed as a fact either", async () => {
    await open(["a", "b"], { fields: ["b"] })
    inHand()
    key("a")
    await nextIsUp("b")
    await hammer(() => {
      key("a")
      key("c")
      click()
    })
    expect(decided).toEqual(["a"])
    await stood()
    key("a")
    await nowDecided(["a", "field"])
  })

  test("nor after a skip", async () => {
    await open(["f", "b"], { fields: ["f"] })
    inHand()
    key("s")
    await nextIsUp("b")
    await hammer(() => key("a"))
    expect(decided).toEqual([])
    await stood()
    key("a")
    await nowDecided(["b"])
  })

  test("nor by a key that is still held, or a finger that came down too early", async () => {
    await open(["a", "b"])
    inHand()
    key("a")
    await nextIsUp("b")
    pointer("pointerdown", approve())
    await stood()
    key("a", true)
    expect(approve()?.disabled).toBe(true)
    pointer("pointerup", approve())
    click()
    expect(decided).toEqual(["a"])
    await tick(500)
    expect(approve()?.disabled).toBe(false)
  })

  test("nor by a swipe that began too early", async () => {
    await open(["a", "b"])
    inHand()
    key("a")
    await nextIsUp("b")
    await tick()
    const article = box.querySelector("article")
    Object.assign(article ?? {}, { setPointerCapture: () => undefined })
    pointer("pointerdown", article, 0)
    pointer("pointermove", article, 150)
    await stood()
    pointer("pointermove", article, 260)
    pointer("pointerup", article, 260)
    await tick()
    expect(decided).toEqual(["a"])
  })

  test("nor when it only came up because the owner left the choice of several", async () => {
    await open(["a", "b"])
    act(() => button("Approve several")?.click())
    await tick()
    act(() => button("Cancel")?.click())
    await waitUntil(() => approve() !== null, "none came up")
    await hammer(click)
    expect(decided).toEqual([])
    await stood()
    click()
    await nowDecided(["a"])
  })
})

test("one the owner goes to is approved at once", async () => {
  await open(["a", "b"])
  act(() => button("To-do b")?.click())
  await waitUntil(
    () => reads.includes("b") && approve()?.disabled === false,
    "it was held back"
  )
  click()
  await nowDecided(["b"])
})
