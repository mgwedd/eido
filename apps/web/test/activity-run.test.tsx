// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ActivityView } from "../components/activity-view"
import { UndoRun } from "../components/activity-run"
import { DoneAutomaticallyCard } from "../components/done-automatically-card"
import { undoRunText } from "../lib/undo"
import { chainOk, entry, run } from "./fixtures/activity"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const text = () => container.textContent ?? ""
const button = (label: string) => {
  const found = [...container.querySelectorAll("button")].find((one) =>
    (one.getAttribute("aria-label") ?? one.textContent ?? "").includes(label)
  )
  if (found === undefined) throw new Error(`no "${label}" button`)
  return found
}
const settle = () =>
  act(async () => void (await new Promise((r) => setTimeout(r, 0))))

/** Answers undo requests in turn, and says what each asked for. */
function answers(...replies: (() => Promise<Response>)[]) {
  const asked: unknown[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      expect(url).toBe("/api/gate/executions/undo")
      expect(init?.method).toBe("POST")
      asked.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "null")
      )
      const reply = replies[asked.length - 1]
      return reply === undefined
        ? Promise.reject(new TypeError("network"))
        : reply()
    })
  )
  return asked
}
const items = (outcomes: Record<string, string>) => () =>
  Promise.resolve(
    Response.json({
      items: Object.entries(outcomes).map(([id, outcome]) => ({ id, outcome })),
    })
  )

const show = (of = run()) => {
  const onSettled = vi.fn()
  const onSignedOut = vi.fn()
  act(() =>
    root.render(
      <UndoRun run={of} onSettled={onSettled} onSignedOut={onSignedOut} />
    )
  )
  return { onSettled, onSignedOut }
}

describe("a run in Activity", () => {
  test("is one line that says who, what and when, and opens to its rows", async () => {
    const changed = {
      displayActor: "auto",
      run: "c1",
      undo: "available",
    } as const
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/audit/chain")
            ? Response.json(chainOk)
            : Response.json({
                entries: [
                  entry(9, { ts: "2026-10-18T09:30:00.000Z" }),
                  entry(8, {
                    ...changed,
                    ts: "2026-10-18T09:10:00.000Z",
                    target: "c3",
                    title: "Buy stamps",
                  }),
                  entry(7, {
                    ...changed,
                    ts: "2026-10-18T09:05:00.000Z",
                    target: "c1",
                    title: "Water the ferns",
                  }),
                ],
                runs: [run()],
              })
        )
      )
    )
    await act(async () => {
      root.render(<ActivityView />)
      await new Promise((r) => setTimeout(r, 0))
    })
    const line = container.querySelector("[data-run=c1]")
    expect(line?.textContent).toContain("Claude made 3 changes")
    expect(line?.textContent).toContain("Add a to-do 2 · Send 1")
    expect(line?.textContent).toContain("Cannot be undone: Send 1")
    expect(button("Undo 2 changes by Claude").textContent).toBe("Undo 2")
    expect(text()).not.toContain("Buy stamps")
    act(() => button("Claude made 3 changes").click())
    expect(line?.textContent).toContain("Buy stamps")
    expect(line?.textContent).toContain("Water the ferns")
    expect(
      line?.querySelector('button[aria-label="Undo: Buy stamps"]')
    ).not.toBeNull()
  })

  test("is one of the three on Today's Done automatically card", () => {
    const auto = { displayActor: "auto", undo: "available" } as const
    act(() =>
      root.render(
        <DoneAutomaticallyCard
          state={{
            status: "ready",
            entries: [
              entry(8, { ...auto, run: "c1", target: "c3" }),
              entry(7, { ...auto, run: "c1", target: "c1" }),
              entry(6, { ...auto, title: "Pay the rent" }),
            ],
            runs: [run()],
          }}
          onRetry={() => undefined}
          onUndoSettled={() => undefined}
          onSignedOut={() => undefined}
        />
      )
    )
    expect(container.querySelectorAll("li")).toHaveLength(2)
    expect(text()).toContain("Claude made 3 changes")
    expect(text()).toContain("Pay the rent")
  })
})

describe("undoing a run", () => {
  test("asks once for every change that can be undone, and reads the log again", async () => {
    const asked = answers(items({ c3: "undone", c1: "undone" }))
    const { onSettled } = show()
    act(() => {
      button("Undo 2 changes").click()
      button("Undo 2 changes").click()
    })
    expect(text()).toContain("Undoing…")
    await settle()
    expect(asked).toEqual([{ ids: ["c3", "c1"] }])
    expect(onSettled).toHaveBeenCalledOnce()
    expect(container.querySelector("[role=status]")?.textContent).toBe(
      "2 undone."
    )
  })

  test("asks again only about changes still being undone", async () => {
    vi.useFakeTimers()
    const asked = answers(
      items({ c3: "undone", c1: "running" }),
      items({ c1: "undone" })
    )
    const { onSettled } = show()
    await act(async () => {
      button("Undo 2 changes").click()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(text()).toContain("1 undone. 1 still being undone.")
    expect(onSettled).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(asked).toEqual([{ ids: ["c3", "c1"] }, { ids: ["c1"] }])
    expect(text()).toContain("2 undone.")
    expect(onSettled).toHaveBeenCalledOnce()
  })

  test("leaving the page stops asking", async () => {
    vi.useFakeTimers()
    const asked = answers(items({ c3: "running", c1: "running" }))
    show()
    await act(async () => {
      button("Undo 2 changes").click()
      await vi.advanceTimersByTimeAsync(10)
    })
    act(() => root.render(null))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(asked).toHaveLength(1)
  })

  test("no answer does not claim that nothing was undone", async () => {
    answers()
    const { onSettled } = show()
    act(() => button("Undo 2 changes").click())
    await settle()
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "No answer. Some may be undone."
    )
    expect(onSettled).toHaveBeenCalledOnce()
  })

  test.each([
    ["a refusal", () => Promise.resolve(new Response(null, { status: 503 }))],
    ["an answer that leaves a change out", items({ c3: "undone" })],
    [
      "an answer that cannot be read",
      () => Promise.resolve(Response.json({ items: "all" })),
    ],
  ])("%s is unconfirmed", async (_, reply) => {
    answers(reply)
    show()
    act(() => button("Undo 2 changes").click())
    await settle()
    expect(container.querySelector("[role=alert]")).not.toBeNull()
  })

  test("a session that ended goes to sign in", async () => {
    answers(() => Promise.resolve(new Response(null, { status: 401 })))
    const { onSignedOut, onSettled } = show()
    act(() => button("Undo 2 changes").click())
    await settle()
    expect(onSignedOut).toHaveBeenCalledOnce()
    expect(onSettled).not.toHaveBeenCalled()
  })

  test("says what was undone before, with no button when nothing is left", () => {
    show(run({ undoIds: [], undone: 2 }))
    expect(text()).toContain("2 undone")
    expect(container.querySelector("button")).toBeNull()
    show(run({ undoIds: [], undone: 3, cannotUndo: [] }))
    expect(text()).toBe("All undone")
    show(run({ undoIds: ["a", "b", "c"], cannotUndo: [] }))
    expect(text()).toBe("Undo all 3")
  })
})

test("each way an undo can end has its own words", () => {
  expect(
    undoRunText(["already_undone", "cannot", "unavailable", "unknown"])
  ).toEqual({
    text: "1 undone. 1 not undone. Try again. 1 can no longer be undone. 1 may or may not be undone. Check in the app.",
    attention: true,
  })
  expect(undoRunText(["undone"])).toEqual({
    text: "1 undone.",
    attention: false,
  })
})
