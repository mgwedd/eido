// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { DeedLines } from "../components/deed-row"
import { ActivityView } from "../components/activity-view"
import { UndoRun } from "../components/activity-run"
import { DoneAutomaticallySection } from "../components/done-automatically-card"
import { undoRunText } from "../lib/undo"
import { cannotUndoText } from "../lib/activity-runs"
import { accessRules, accessView } from "./fixtures/access"
import { chainOk, entry, run } from "./fixtures/activity"
import { json, stubOwnerGate } from "./owner-gate"
import { Shell } from "./thing-harness"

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
const links = () =>
  [...container.querySelectorAll("a")].map((a) => [
    a.textContent,
    a.getAttribute("href"),
  ])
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
    expect(line?.textContent).toContain("Can’t be undone: Send 1")
    expect(button("Undo 2 changes by Claude").textContent).toBe("Undo 2")
    expect(text()).not.toContain("Buy stamps")
    act(() => button("Claude made 3 changes").click())
    await settle()
    expect(line?.textContent).toContain("Buy stamps")
    expect(line?.textContent).toContain("Water the ferns")
    // Each row says who made it, as the line over them does.
    expect(line?.textContent).toContain("Claude on its own, ")
    expect(line?.textContent).not.toContain("eido on its own")
    expect(
      line?.querySelector('button[aria-label="Undo: Buy stamps"]')
    ).not.toBeNull()
  })

  test("its name leads to all of it where the list is short", () => {
    act(() =>
      root.render(
        <DeedLines
          lines={[{ entry: entry(8), run: { of: run(), entries: [] } }]}
          todos={new Map()}
          onUndoSettled={() => undefined}
        />
      )
    )
    const name = [...container.querySelectorAll("a")].find(
      (link) => link.textContent === "Claude made 3 changes"
    )
    expect(name?.getAttribute("href")).toBe("/?open=done&run=c1")
  })

  test("opens to every one of its changes, page by page", async () => {
    let fails = true
    const asked: string[] = []
    const change = (seq: number, target: string, title: string) =>
      entry(seq, {
        displayActor: "auto",
        undo: "available",
        action: "execute",
        target,
        title,
      })
    const pages: Record<string, () => object | undefined> = {
      "run=c1&limit=50": () => ({
        entries: [change(90, "c3", "Buy stamps")],
        runs: [run()],
        nextBefore: 90,
      }),
      "run=c1&limit=50&before=90": () =>
        fails
          ? undefined
          : {
              entries: [change(70, "c1", "Mend the shed roof")],
              runs: [run()],
            },
      "limit=50&view=actions": () => ({
        entries: [change(90, "c3", "Buy stamps")].map((one) => ({
          ...one,
          run: "c1",
        })),
        runs: [run()],
      }),
    }
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/audit/chain"))
          return Promise.resolve(Response.json(chainOk))
        const query = url.split("/api/gate/audit?")[1] ?? ""
        asked.push(query)
        const page = pages[query]?.()
        return Promise.resolve(
          page === undefined
            ? new Response(null, { status: 503 })
            : Response.json(page)
        )
      })
    )
    act(() => root.render(<ActivityView />))
    await settle()
    const line = () => container.querySelector("[data-run=c1]")?.textContent
    act(() => button("Claude made 3 changes").click())
    expect(line()).toContain("Loading…")
    await settle()
    expect(line()).toContain("Couldn't load these changes.")
    fails = false
    // The card's other reads failed too, and have a Retry of their own.
    const retry = [...container.querySelectorAll("[data-run=c1] button")].find(
      ({ textContent }) => textContent === "Retry"
    )
    act(() => (retry as HTMLButtonElement | undefined)?.click())
    await settle()
    expect(line()).toContain("Buy stamps")
    expect(line()).toContain("Mend the shed roof")
    expect(asked.filter((query) => query.startsWith("run="))).toEqual([
      "run=c1&limit=50",
      "run=c1&limit=50&before=90",
      "run=c1&limit=50",
      "run=c1&limit=50&before=90",
    ])
  })

  test("an alert about many changes leads to that run alone, with all of it", async () => {
    let undone = false
    const calls = stubOwnerGate({
      "/audit?run=c1&limit=50": () =>
        json(200, {
          entries: [
            entry(8, {
              displayActor: "auto",
              action: "execute",
              undo: undone ? "done" : "available",
              target: "c3",
              title: "Buy stamps",
            }),
          ],
          runs: [run(undone ? { undoIds: [], undone: 2 } : {})],
        }),
      "/executions/undo": () => {
        undone = true
        return json(200, {
          items: ["c3", "c1"].map((id) => ({ id, outcome: "undone" })),
        })
      },
    })
    act(() =>
      root.render(
        <Shell>
          <ActivityView runId="c1" size="card" />
        </Shell>
      )
    )
    expect(text()).toContain("Loading the changes…")
    await settle()
    expect(container.querySelector("h2")?.textContent).toBe(
      "Claude made 3 changes"
    )
    expect(text()).toContain("Buy stamps")
    expect(text()).toContain("Claude on its own, ")
    expect(text()).toContain("Stop")
    act(() => button("Undo 2 changes by Claude").click())
    await settle()
    await settle()
    expect(calls.map(({ path }) => path)).toEqual([
      "/audit?run=c1&limit=50",
      "/executions/undo",
      "/audit?run=c1&limit=50",
    ])
    expect(text()).toContain("2 undone")
  })

  test.each([
    ["card", 5, [["2 more", "/?open=done&run=c1&full=1"]]],
    ["full", 7, []],
  ] as const)(
    "a run by itself at %s size shows %i of its 7 changes",
    async (size, count, more) => {
      stubOwnerGate({
        "/audit?run=c1&limit=50": json(200, {
          entries: Array.from({ length: 7 }, (_, n) =>
            entry(20 - n, { target: `c${String(n)}` })
          ),
          runs: [run()],
        }),
      })
      act(() => root.render(<ActivityView runId="c1" size={size} />))
      await settle()
      expect(container.querySelectorAll("li[data-kind]")).toHaveLength(count)
      expect(links().filter(([, href]) => href?.includes("run="))).toEqual(more)
    }
  )

  test.each([
    ["nothing was changed", { entries: [] }, "Nothing was changed here."],
    ["it cannot be read", undefined, "Couldn't load these changes."],
  ])("a run by itself says when %s", async (_, page, said) => {
    stubOwnerGate({
      "/audit?run=c9&limit=50":
        page === undefined ? json(503, {}) : json(200, page),
    })
    act(() => root.render(<ActivityView runId="c9" />))
    await settle()
    expect(text()).toContain(said)
    expect(links()).toEqual([["What eido did", "/?open=done"]])
  })

  test("is one of the three on Today's Done automatically card", () => {
    const auto = { displayActor: "auto", undo: "available" } as const
    act(() =>
      root.render(
        <DoneAutomaticallySection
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
        />
      )
    )
    expect(container.querySelectorAll("li")).toHaveLength(2)
    expect(text()).toContain("Claude made 3 changes")
    expect(text()).toContain("Pay the rent")
  })
})

describe("what of a run can't be undone", () => {
  const one = { kind: "things.update_todo", count: 5 }
  test("is named as the gate names it, and the rest counted", () => {
    const named = { ...one, titles: ["Buy soil", "Water the plot", "Sow"] }
    expect(cannotUndoText(run({ cannotUndo: [named] }))).toBe(
      "Buy soil, Water the plot, Sow and 2 more"
    )
    expect(
      cannotUndoText(
        run({
          cannotUndo: [
            { ...one, count: 1, titles: ["Buy soil"] },
            { kind: "email.send", count: 2 },
          ],
        })
      )
    ).toBe("Buy soil · Send 2")
  })
  test("is counted by kind where the gate has no names", () => {
    expect(cannotUndoText(run({ cannotUndo: [one] }))).toBe("Change a to-do 5")
    expect(cannotUndoText(run({ cannotUndo: [] }))).toBeUndefined()
  })
})

describe("Stop beside Undo", () => {
  const auto = entry(8, { displayActor: "auto", undo: "available" })
  const render = (of = run(), entries = [auto]) =>
    act(() =>
      root.render(
        <UndoRun
          run={of}
          entries={entries}
          onSettled={() => undefined}
          onSignedOut={() => undefined}
        />
      )
    )
  const EMAIL = "area:email"
  const rules = accessRules({
    lines: [
      {
        party: "claude",
        thing: "area:todos",
        see: 100,
        hide: ["numbers"],
        act: 2,
      },
      { party: "claude", thing: EMAIL, see: 40, hide: [], act: 1 },
    ],
  })
  const stopOne = "Stop Claude changing to-dos"

  test("closes that party's changes to to-dos and nothing else, with one tap", async () => {
    const next = accessView({ rules })
    const calls = stubOwnerGate({
      "/access": json(200, accessView({ rules })),
      "/access/close": json(200, next),
    })
    render()
    act(() => button(stopOne).click())
    await settle()
    expect(calls.map(({ path }) => path)).toEqual(["/access", "/access/close"])
    const sent = calls[1]?.body as { rules: typeof rules }
    expect(sent.rules.lines).toEqual([
      { ...rules.lines[0], act: 0 },
      rules.lines[1],
    ])
    expect(document.activeElement?.textContent).toBe(
      "Claude can’t change to-dos now."
    )
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "/?open=access&thing=area%3Atodos&party=claude"
    )
    expect(text()).not.toContain("Stop")
  })

  test("reads rules that changed on the way and closes those", async () => {
    const newer = accessView({
      rules: { ...rules, dial: 1 },
      hash: "b".repeat(64),
    })
    let reads = 0
    const calls = stubOwnerGate({
      "/access": () => json(200, reads++ === 0 ? accessView({ rules }) : newer),
      "/access/close": () =>
        reads < 2
          ? json(409, { code: "stale", message: "changed" })
          : json(200, newer),
    })
    render()
    act(() => button(stopOne).click())
    await settle()
    expect(calls.map(({ path }) => path)).toEqual([
      "/access",
      "/access/close",
      "/access",
      "/access/close",
    ])
    expect(calls[3]?.body).toMatchObject({ replaces: newer.hash })
    expect(text()).toContain("Claude can’t change to-dos now.")
  })

  test("says when the Mac did not answer, and can be pressed again", async () => {
    stubOwnerGate({ "/access": json(503, {}) })
    render()
    act(() => button(stopOne).click())
    await settle()
    expect(text()).toContain("No answer from your Mac. Nothing changed.")
    expect(button(stopOne).disabled).toBe(false)
  })

  test("says so when there was nothing left to stop", async () => {
    const lines = rules.lines.map((line) => ({ ...line, act: 0 as const }))
    const calls = stubOwnerGate({
      "/access": json(200, accessView({ rules: { ...rules, lines } })),
    })
    render()
    act(() => button(stopOne).click())
    await settle()
    expect(calls).toHaveLength(1)
    expect(text()).toContain("Claude can’t change to-dos now.")
  })

  test("is not there for a run the owner approved, or one with no to-dos", () => {
    render(run(), [entry(8, { displayActor: "you", undo: "available" })])
    expect(text()).not.toContain("Stop")
    render(run({ kinds: [{ kind: "email.label", count: 3 }] }))
    expect(text()).not.toContain("Stop")
    // One that nothing can undo still says that nobody was asked.
    render(run(), [
      entry(8, { displayActor: "auto", action: "execute", undo: "none" }),
    ])
    expect(text()).toContain("Stop")
  })
})

describe("undoing a run", () => {
  test("says what was left as it is, with what stood there before", async () => {
    answers(() =>
      Promise.resolve(
        Response.json({
          items: [
            {
              id: "c3",
              outcome: "undone",
              notPutBack: [
                { field: "notes", before: "Two bags of soil" },
                { field: "time" },
              ],
            },
            { id: "c1", outcome: "undone" },
          ],
        })
      )
    )
    show()
    act(() => button("Undo 2 changes").click())
    await settle()
    expect(text()).toContain("Not put back: notes, time.")
    expect(text()).toContain("The notes before: Two bags of soil")
  })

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
    show(run({ changes: 1, undoIds: ["c1"], cannotUndo: [], undone: 0 }))
    expect(text()).toBe("Undo")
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
