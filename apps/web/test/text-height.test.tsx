// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { QueueEditForm } from "../components/queue-edit-sheet"
import { RepliesView } from "../components/replies-view"
import { NOW } from "./fixtures/ledger"
import { serve } from "./replies-server"
import { waitUntil } from "./wait-until"

// What a model wrote is read before it is sent, so its box is as high as the text, also in a
// browser that has no `field-sizing: content`.

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const TEXT_PX = 900
let root: Root

beforeEach(() => {
  const container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  vi.stubGlobal("CSS", {
    supports: (property: string) => property !== "field-sizing",
  })
  vi.spyOn(
    HTMLTextAreaElement.prototype,
    "scrollHeight",
    "get"
  ).mockReturnValue(TEXT_PX)
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ""
})

const box = (text: string) =>
  [...document.querySelectorAll("textarea")].find(({ value }) =>
    value.includes(text)
  )

test("a prepared reply shows all of its text over Send", async () => {
  serve()
  act(() => root.render(<RepliesView now={NOW} />))
  await waitUntil(() => box("Sunday") !== undefined, "no prepared reply")
  expect(box("Sunday")?.style.height).toBe(`${String(TEXT_PX)}px`)
})

test("a change that is edited shows all of its text", () => {
  act(() =>
    root.render(
      <QueueEditForm
        intentId="intent-a"
        kind="email.send"
        payload={JSON.stringify({
          kind: "email.send",
          args: {
            to: ["kai@example.invalid"],
            subject: "Dinner",
            body: "See you on Sunday.",
          },
        })}
        strength="passkey"
        busy={false}
        refusal={null}
        onSubmit={() => undefined}
        onCancel={() => undefined}
      />
    )
  )
  expect(box("Sunday")?.style.height).toBe(`${String(TEXT_PX)}px`)
})
