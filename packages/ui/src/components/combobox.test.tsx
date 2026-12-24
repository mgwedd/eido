// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { cleanup, mount } from "../test-utils"
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "./combobox"

afterEach(cleanup)

type Group = { title: string; items: string[] }
const groups: Group[] = [
  { title: "Boats", items: ["Sloop", "Ketch"] },
  { title: "Birds", items: ["Heron"] },
]

const picker = (onPick: (value: string | null) => void) => (
  <Combobox<string>
    items={groups}
    defaultValue="Ketch"
    defaultOpen
    onValueChange={onPick}
  >
    <ComboboxTrigger>Ketch</ComboboxTrigger>
    <ComboboxContent aria-label="Pick one">
      <ComboboxInput aria-label="Find one" />
      <ComboboxEmpty>No match</ComboboxEmpty>
      <ComboboxList>
        {(group: Group) => (
          <ComboboxGroup key={group.title} items={group.items}>
            <ComboboxLabel>{group.title}</ComboboxLabel>
            <ComboboxCollection>
              {(item: string) => (
                <ComboboxItem key={item} value={item}>
                  {item}
                </ComboboxItem>
              )}
            </ComboboxCollection>
          </ComboboxGroup>
        )}
      </ComboboxList>
    </ComboboxContent>
  </Combobox>
)

const options = () =>
  [...document.querySelectorAll("[role=option]")].map((one) => one.textContent)

function find(text: string) {
  const input = document.querySelector<HTMLInputElement>(
    '[data-slot="combobox-input"]'
  )
  if (input === null) throw new Error("no search")
  act(() => {
    // The prototype's own setter, so React sees a change it did not make.
    Reflect.set(HTMLInputElement.prototype, "value", text, input)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

test("lists the items under their headings, with the chosen one marked", () => {
  mount(picker(() => undefined))
  expect(options()).toEqual(["Sloop", "Ketch", "Heron"])
  expect(
    [...document.querySelectorAll("[data-slot=combobox-label]")].map(
      (one) => one.textContent
    )
  ).toEqual(["Boats", "Birds"])
  expect(
    document.querySelector("[role=option][aria-selected=true]")?.textContent
  ).toBe("Ketch")
})

test("the search narrows the list, drops empty groups and says when nothing is left", () => {
  mount(picker(() => undefined))
  find("her")
  expect(options()).toEqual(["Heron"])
  expect(document.querySelectorAll("[data-slot=combobox-label]")).toHaveLength(
    1
  )
  find("zebra")
  expect(options()).toEqual([])
  expect(
    document.querySelector("[data-slot=combobox-empty]")?.textContent
  ).toBe("No match")
})

test("picking one hands on its value", () => {
  const onPick = vi.fn()
  mount(picker(onPick))
  const heron = [...document.querySelectorAll("[role=option]")].at(-1)
  act(() => {
    heron?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }))
    heron?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  expect(onPick.mock.calls[0]?.[0]).toBe("Heron")
})
