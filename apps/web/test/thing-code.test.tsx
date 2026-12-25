// @vitest-environment happy-dom
import { act, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { ThingCard as Card } from "../components/thing-card"
import type { useCodeAhead as CodeAhead } from "../components/things/code"
import type { CardEntry } from "../lib/chat-log"
import { THINGS, type ThingKind } from "../lib/things"

// The code of each card comes when a test says so.

type Code = { default: () => React.ReactNode }
/** The kinds whose code was asked for, in order. */
const asked = vi.hoisted((): string[] => [])
const answers = vi.hoisted(
  () =>
    new Map<
      string,
      { come: (code: object) => void; fail: (error: Error) => void }
    >()
)
vi.mock("../components/things", () => ({
  THING_CODE: Object.fromEntries(
    THINGS.map(({ kind }) => [
      kind,
      () => {
        asked.push(kind)
        return new Promise((come, fail) => answers.set(kind, { come, fail }))
      },
    ])
  ),
}))

const inAct = (on: boolean) => {
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = on
}

let container: HTMLElement
let root: Root
let ThingCard: typeof Card
let useCodeAhead: typeof CodeAhead

beforeEach(async () => {
  inAct(true)
  asked.length = 0
  answers.clear()
  // Each test starts with no code here yet, as a new page does.
  vi.resetModules()
  ;({ ThingCard } = await import("../components/thing-card"))
  ;({ useCodeAhead } = await import("../components/things/code"))
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  inAct(true)
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const card = (kind: ThingKind): CardEntry => ({
  type: "card",
  id: kind,
  thread: "main",
  kind,
  params: {},
  folded: false,
})
const cardOf = (kind: ThingKind) => (
  <ThingCard
    key={kind}
    card={card(kind)}
    full={false}
    active
    asked={null}
    mayFocus={() => false}
    onFull={() => undefined}
    onClose={() => undefined}
    onTouch={() => undefined}
    onUnsaved={() => undefined}
  />
)
const codeOf = (kind: string): Code => ({
  default: () => <p>{`${kind} is here`}</p>,
})
const come = (kind: ThingKind) =>
  act(async () => {
    answers.get(kind)?.come(codeOf(kind))
    await Promise.resolve()
  })
const fail = (kind: ThingKind) =>
  act(async () => {
    answers.get(kind)?.fail(new Error("no such file"))
    await Promise.resolve()
  })
const bodyOf = (kind: ThingKind) =>
  container.querySelector(`[data-thing="${kind}"]`)
const loading = (kind: ThingKind) =>
  bodyOf(kind)?.querySelector('[aria-busy="true"]') instanceof Element
const retry = () =>
  act(() =>
    container.querySelector<HTMLElement>("[role=alert] + button")?.click()
  )

describe("a card and its code", () => {
  test("stands as loading until the code comes, and is drawn with it at once", async () => {
    act(() => root.render(cardOf("bills")))
    expect(loading("bills")).toBe(true)
    await come("bills")
    expect(loading("bills")).toBe(false)
    expect(bodyOf("bills")?.textContent).toContain("bills is here")
  })

  test("is not held back once its code is here", async () => {
    // As in a browser: `act` would leave out a wait of React's own.
    inAct(false)
    const pause = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms))
    root.render(cardOf("bills"))
    await vi.waitFor(() => expect(answers.has("bills")).toBe(true))
    expect(loading("bills")).toBe(true)
    answers.get("bills")?.come(codeOf("bills"))
    await pause(100)
    expect(bodyOf("bills")?.textContent).toContain("bills is here")
  })

  test("whose code is here opens with no sign of loading", async () => {
    act(() => root.render(cardOf("bills")))
    await come("bills")
    act(() => root.render(null))
    let busy: boolean | undefined
    function See() {
      useEffect(() => {
        busy = loading("bills")
      })
      return null
    }
    act(() => root.render([<See key="see" />, cardOf("bills")]))
    expect(busy).toBe(false)
    expect(asked).toEqual(["bills"])
  })

  test("says when its code did not come, and Retry fetches it again", async () => {
    act(() => root.render(cardOf("bills")))
    await fail("bills")
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "Couldn't load this card."
    )
    retry()
    expect(asked).toEqual(["bills", "bills"])
    expect(loading("bills")).toBe(true)
    await come("bills")
    expect(bodyOf("bills")?.textContent).toContain("bills is here")
  })

  test("whose code is gone for good reloads the page on the second Retry", async () => {
    const reload = vi.fn()
    vi.stubGlobal("location", { ...window.location, reload })
    act(() => root.render(cardOf("bills")))
    await fail("bills")
    retry()
    await fail("bills")
    expect(reload).not.toHaveBeenCalled()
    retry()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(asked).toHaveLength(2)
  })
})

describe("the code of the cards, ahead of time", () => {
  function Ahead({ devPanel = false }: { devPanel?: boolean }) {
    useCodeAhead(devPanel)
    return null
  }
  const START: readonly ThingKind[] = ["day", "waiting", "bills"]
  /** Lets the page be idle for a while. */
  const idle = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms))
  const busy = (html: string) => {
    const el = document.createElement("div")
    el.innerHTML = html
    container.append(el)
    return el
  }
  /** Answers everything asked for until nothing more is. */
  const all = async () => {
    for (let at = 0; at < asked.length; at += 1) {
      const kind = THINGS.find((thing) => thing.kind === asked[at])?.kind
      if (kind !== undefined) await come(kind)
      await idle()
    }
  }
  beforeEach(() => {
    vi.useFakeTimers()
  })

  test("comes one after another", async () => {
    act(() => root.render(<Ahead />))
    await idle()
    expect(asked).toEqual(START.slice(0, 1))
    await idle(60_000)
    expect(asked).toEqual(START.slice(0, 1))
    await come("day")
    await idle()
    expect(asked).toEqual(START.slice(0, 2))
    await all()
    expect(asked).toEqual(
      THINGS.map(({ kind }) => kind).filter((kind) => kind !== "dev")
    )
  })

  test("has the developer panel where the build has one", async () => {
    act(() => root.render(<Ahead devPanel />))
    await idle()
    await all()
    expect(asked).toContain("dev")
  })

  test.each([
    ["the day is loading", '<div data-slot="skeleton"></div>'],
    ["a question is being answered", '<div aria-busy="true"></div>'],
  ])("waits while %s", async (_, html) => {
    const wait = busy(html)
    act(() => root.render([<Ahead key="ahead" />, cardOf("money")]))
    await come("money")
    asked.length = 0
    container.append(wait)
    await idle(5_000)
    expect(asked).toEqual([])
    wait.remove()
    await idle(1_000)
    expect(asked).toEqual(["day"])
  })

  test("does not keep back a card that is opened meanwhile", async () => {
    act(() => root.render(<Ahead />))
    await idle()
    act(() => root.render([<Ahead key="ahead" />, cardOf("look")]))
    expect(asked).toEqual(["day", "look"])
    await come("look")
    expect(bodyOf("look")?.textContent).toContain("look is here")
  })

  test("a card opened while its code is on the way does not ask twice", async () => {
    act(() => root.render(<Ahead key="ahead" />))
    await idle()
    act(() => root.render([<Ahead key="ahead" />, cardOf("day")]))
    expect(asked).toEqual(["day"])
    await come("day")
    expect(bodyOf("day")?.textContent).toContain("day is here")
  })

  test.each([
    [{ saveData: true, effectiveType: "4g" }],
    [{ saveData: false, effectiveType: "3g" }],
  ])("asks for nothing with %o", async (connection) => {
    vi.stubGlobal("navigator", { ...navigator, connection })
    act(() => root.render(<Ahead />))
    await idle(60_000)
    expect(asked).toEqual([])
  })

  test("stops when the connection becomes slow", async () => {
    const connection = { effectiveType: "4g" }
    vi.stubGlobal("navigator", { ...navigator, connection })
    act(() => root.render(<Ahead />))
    await idle()
    connection.effectiveType = "2g"
    await come("day")
    await idle(60_000)
    expect(asked).toEqual(["day"])
  })

  test("stops when code does not come, and the card fetches it when it opens", async () => {
    act(() => root.render(<Ahead key="ahead" />))
    await idle()
    await fail("day")
    await idle(60_000)
    expect(asked).toEqual(["day"])
    act(() => root.render([<Ahead key="ahead" />, cardOf("day")]))
    expect(asked).toEqual(["day", "day"])
  })

  test("ends with the chat", async () => {
    act(() => root.render(<Ahead />))
    await idle()
    act(() => root.render(null))
    await come("day")
    await idle(60_000)
    expect(asked).toEqual(["day"])
  })

  test("goes on only when the browser says it is idle, where it can say so", async () => {
    let run: (() => void) | undefined
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
      run = callback
      return 7
    })
    const cancel = vi.fn()
    vi.stubGlobal("cancelIdleCallback", cancel)
    act(() => root.render(<Ahead />))
    await idle(60_000)
    expect(asked).toEqual([])
    run?.()
    expect(asked).toEqual(["day"])
    await come("day")
    act(() => root.render(null))
    expect(cancel).toHaveBeenCalledWith(7)
  })
})
