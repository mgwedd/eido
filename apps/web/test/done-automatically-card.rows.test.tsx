// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, test, vi } from "vitest"

import { DoneAutomaticallyCard } from "../components/done-automatically-card"
import { entry } from "./fixtures/activity"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => vi.unstubAllGlobals())

const noop = () => undefined
const html = (description?: string) =>
  renderToStaticMarkup(
    <DoneAutomaticallyCard
      state={{
        status: "ready",
        entries: [
          entry(5, {
            displayActor: "auto",
            actor: "policy",
            action: "execute",
            undo: "available",
            ...(description === undefined ? {} : { description }),
          }),
        ],
      }}
      onRetry={noop}
      onUndoSettled={noop}
      onSignedOut={noop}
    />
  )

test("shows the gate's description in place of the raw action name", () => {
  const markup = html("Marked 4 messages read in Gmail")
  expect(markup).toContain("Marked 4 messages read in Gmail")
  expect(markup).not.toContain("execute")
})

test("falls back to the action in words when the row has no description", () => {
  expect(html()).toContain(">Did what was approved or allowed<")
})

test("says the day with the time, and shows no id", () => {
  const markup = html("Marked 4 messages read in Gmail")
  // 09:04 UTC on the 18th is still the 17th west of UTC-9.
  const day = new Date("2026-10-18T09:04:12.000Z").getDate()
  expect(markup).toMatch(
    new RegExp(`<time[^>]*>[^<]*\\b${day}\\b[^<]*, [^<]*:04`)
  )
  expect(markup).not.toContain("credential-1")
})

test("two of the same change are told apart by name, on the row and on its Undo", async () => {
  const asked: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) => {
      asked.push(typeof url === "string" ? url : "")
      return Promise.resolve(
        Response.json({
          todos: [{ id: "t-1", title: "Water the ferns", status: "completed" }],
        })
      )
    })
  )
  const auto = {
    displayActor: "auto",
    actor: "executor",
    action: "execute",
    undo: "available",
  } as const
  const container = document.createElement("div")
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <DoneAutomaticallyCard
        state={{
          status: "ready",
          entries: [
            entry(6, {
              ...auto,
              target: "i-6",
              description: "Added a to-do in Things",
              title: "Buy stamps",
            }),
            entry(5, {
              ...auto,
              target: "i-5",
              description: "Completed a to-do in Things",
              thingsTodoId: "t-1",
            }),
          ],
        }}
        onRetry={noop}
        onUndoSettled={noop}
        onSignedOut={noop}
      />
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  const rows = [...container.querySelectorAll("li")]
  expect(rows[0]?.textContent).toMatch(/^Buy stampsAdded a to-do in Things · /)
  expect(rows[1]?.textContent).toMatch(
    /^Water the fernsCompleted a to-do in Things · /
  )
  expect(
    [...container.querySelectorAll("button")].map((button) =>
      button.getAttribute("aria-label")
    )
  ).toEqual(["Undo: Buy stamps", "Undo: Water the ferns"])
  expect(asked).toEqual(["/api/core/things/todos?ids=t-1"])
  act(() => root.unmount())
})
