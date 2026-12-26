// @vitest-environment happy-dom
import { act, useRef, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"
import { useKeptFocus } from "../hooks/use-kept-focus"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

// The hook looks a turn after the page changed, which it is told a turn late itself. On a busy
// machine all of that can come due at once, so each turn is waited for and not only some time.
const settle = (action: () => void = () => undefined) =>
  act(async () => {
    action()
    for (const wait of [10, 0, 0, 0])
      await new Promise((resolve) => setTimeout(resolve, wait))
  })
const find = (label: string): HTMLElement => {
  const found = [
    ...document.querySelectorAll<HTMLElement>("button, input, section, li"),
  ].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === label)
  if (found === undefined) throw new Error(`${label} is missing`)
  return found
}
const focused = () =>
  document.activeElement?.getAttribute("aria-label") ??
  document.activeElement?.textContent

/** A row whose Take back gives way to a word, as Undo does. */
function Row({ name, onRemove }: { name: string; onRemove: () => void }) {
  const [taken, setTaken] = useState(false)
  return (
    <li aria-label={`Row ${name}`}>
      {taken ? (
        <span role="status">Taken back</span>
      ) : (
        <button onClick={() => setTaken(true)}>{`Take back ${name}`}</button>
      )}
      <button onClick={onRemove}>{`Remove ${name}`}</button>
    </li>
  )
}

/** A card of rows, each with a Remove that takes the row away and an Undo that gives way. */
function Card({
  rows: first,
  add = true,
}: {
  rows: readonly string[]
  add?: boolean
}) {
  const card = useRef<HTMLElement>(null)
  const content = useRef<HTMLDivElement>(null)
  useKeptFocus(content, card)
  const [rows, setRows] = useState(first)
  const [undo, setUndo] = useState<"idle" | "busy" | "failed" | "done">("idle")
  return (
    <section ref={card} aria-label="Card" tabIndex={-1}>
      <button>Open full size</button>
      <div ref={content}>
        {undo === "done" ? (
          <p role="status">Undone</p>
        ) : undo === "failed" ? (
          <button onClick={() => setUndo("done")}>Retry</button>
        ) : (
          <button disabled={undo === "busy"} onClick={() => setUndo("busy")}>
            Undo
          </button>
        )}
        <ul>
          {rows.map((row) => (
            <Row
              key={row}
              name={row}
              onRemove={() => setRows(rows.filter((other) => other !== row))}
            />
          ))}
        </ul>
        {add ? <button>Add</button> : null}
        <button tabIndex={-1} onClick={() => setUndo("idle")}>
          works again
        </button>
        <button tabIndex={-1} onClick={() => setUndo("failed")}>
          fails
        </button>
      </div>
    </section>
  )
}
const press = (label: string) =>
  settle(() => {
    find(label).focus()
    find(label).click()
  })

/** Enter as a browser takes it: the button that has the keyboard is pressed, anything else is not. */
const enter = () =>
  settle(() => {
    const { activeElement } = document
    if (activeElement instanceof HTMLButtonElement) activeElement.click()
  })
const left = () =>
  [...document.querySelectorAll("li")].map((row) => row.textContent)

test("a held or doubled key undoes and removes one thing, not the next one too", async () => {
  await settle(() => root.render(<Card rows={["a", "b", "c"]} />))
  find("Take back a").focus()
  await enter()
  await enter()
  expect(focused()).toBe("Row a")
  expect(left()).toEqual([
    "Taken backRemove a",
    "Take back bRemove b",
    "Take back cRemove c",
  ])
  find("Remove a").focus()
  for (let repeat = 0; repeat < 5; repeat++) await enter()
  expect(focused()).toBe("Row b")
  expect(left()).toEqual(["Take back bRemove b", "Take back cRemove c"])
  // Only while it has the keyboard does the row stand among what can.
  expect(find("Row b").tabIndex).toBe(-1)
  find("Remove b").focus()
  expect(find("Row b").hasAttribute("tabindex")).toBe(false)
})

test("a row that goes while it has the keyboard gives it to the next", async () => {
  await settle(() => root.render(<Card rows={["a", "b", "c"]} />))
  await press("Remove a")
  await settle(() => find("Remove b").click())
  expect(focused()).toBe("Row c")
})

test("removing a row leads to the next one, and from the last to what follows", async () => {
  await settle(() => root.render(<Card rows={["a", "b"]} />))
  await press("Remove a")
  expect(focused()).toBe("Row b")
  await press("Remove b")
  expect(focused()).toBe("Add")
})

test("with nothing after it the control before has the keyboard, and in an empty card the card", async () => {
  await settle(() => root.render(<Card rows={["a"]} add={false} />))
  await press("Remove a")
  expect(focused()).toBe("Undo")
  await press("Undo")
  await settle(() => find("fails").click())
  expect(focused()).toBe("Retry")
  await press("Retry")
  expect(focused()).toBe("Card")
})

test("a control that was off for a moment gets it back", async () => {
  await settle(() => root.render(<Card rows={["a"]} />))
  await press("Undo")
  // A browser takes the focus from a control that goes off; the DOM here does not.
  find("Undo").blur()
  await settle()
  await settle(() => find("works again").click())
  expect(focused()).toBe("Undo")
})

test("what the owner left is not brought back", async () => {
  await settle(() => root.render(<Card rows={["a"]} />))
  find("Remove a").focus()
  await settle(() => find("Remove a").blur())
  await settle(() => find("Remove a").click())
  expect(document.activeElement).toBe(document.body)
})

test("a dialog over the card that took the control away gives the focus back to the card", async () => {
  await settle(() => root.render(<Card rows={["a", "b"]} />))
  const dialog = document.createElement("div")
  dialog.setAttribute("role", "dialog")
  dialog.innerHTML = "<button>Yes</button>"
  document.body.append(dialog)
  find("Remove a").focus()
  await settle(() => find("Yes").focus())
  await settle(() => find("Remove a").click())
  expect(focused()).toBe("Yes")
  await settle(() => dialog.remove())
  expect(focused()).toBe("Row b")
})

test("a card the owner has gone on from does not take the keyboard back", async () => {
  await settle(() => root.render(<Card rows={["a"]} />))
  const other = document.createElement("button")
  document.body.append(other)
  find("Remove a").focus()
  other.focus()
  await settle(() => find("Remove a").click())
  await settle(() => other.remove())
  expect(document.activeElement).toBe(document.body)
})
