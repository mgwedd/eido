// @vitest-environment happy-dom
import { act, useRef, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ThingContentProvider } from "../components/things/context"
import { useWorkChanged, WORK_CHANGED_MS } from "../hooks/use-work-changed"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
let reads: string[]

beforeEach(() => {
  vi.useFakeTimers()
  reads = []
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

/** One list in a card, with a button that decides something in it. */
function List({ name, paused = false }: { name: string; paused?: boolean }) {
  const changed = useWorkChanged(() => reads.push(name), { paused })
  return <button onClick={changed}>{name}</button>
}
function Card({ children }: { children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null)
  return (
    <ThingContentProvider value={content}>
      <div ref={content} tabIndex={-1}>
        {children}
      </div>
    </ThingContentProvider>
  )
}
const show = (tree: ReactNode) => act(() => root.render(tree))
const button = (name: string) => {
  const found = [...container.querySelectorAll("button")].find(
    ({ textContent }) => textContent === name
  )
  if (found === undefined) throw new Error(`no ${name}`)
  return found
}
const decide = (name: string) => act(() => button(name).click())
const wait = (ms = WORK_CHANGED_MS) =>
  act(() => void vi.advanceTimersByTime(ms))

test("a change in one card is read by the others, and not by itself", () => {
  show(
    <>
      <List name="header" />
      <Card>
        <List name="replies" />
      </Card>
      <Card>
        <List name="waiting" />
      </Card>
    </>
  )
  decide("replies")
  expect(reads).toEqual([])
  wait()
  expect(reads.sort()).toEqual(["header", "waiting"])
})

test("many changes in a row are read once", () => {
  show(
    <>
      <List name="header" />
      <Card>
        <List name="waiting" />
      </Card>
    </>
  )
  for (let n = 0; n < 20; n += 1) decide("waiting")
  wait()
  wait()
  expect(reads).toEqual(["header"])
})

test("a card with the keyboard in it is read once the owner leaves it", () => {
  show(
    <>
      <Card>
        <List name="replies" />
      </Card>
      <Card>
        <List name="waiting" />
      </Card>
    </>
  )
  act(() => button("waiting").focus())
  decide("replies")
  wait(10 * WORK_CHANGED_MS)
  expect(reads).toEqual([])
  act(() => button("replies").focus())
  wait()
  expect(reads).toEqual(["waiting"])
})

test("the keyboard on the card itself is on nothing that can go away", () => {
  show(
    <>
      <List name="header" />
      <Card>
        <List name="waiting" />
      </Card>
    </>
  )
  act(() => button("waiting").parentElement?.focus())
  decide("header")
  wait()
  expect(reads).toEqual(["waiting"])
})

test("another list of the same card is read at once, where the owner looks for it", () => {
  show(
    <Card>
      <List name="one bill" />
      <List name="all bills" />
    </Card>
  )
  act(() => button("one bill").focus())
  decide("one bill")
  wait()
  expect(reads).toEqual(["all bills"])
})

test("what changes while a list is held is read when it is let go", () => {
  const tree = (paused: boolean) => (
    <>
      <List name="replies" />
      <List name="waiting" paused={paused} />
    </>
  )
  show(tree(true))
  decide("replies")
  wait(10 * WORK_CHANGED_MS)
  expect(reads).toEqual([])
  show(tree(false))
  wait()
  expect(reads).toEqual(["waiting"])
})

test("a list that is gone reads nothing", () => {
  show(
    <>
      <List name="replies" />
      <List name="waiting" />
    </>
  )
  decide("replies")
  show(<List name="replies" />)
  wait()
  expect(reads).toEqual([])
})
