// @vitest-environment happy-dom
import { afterEach, expect, test } from "vitest"
import { cleanup, mount } from "../test-utils"
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from "./native-select"

afterEach(cleanup)

test("NativeSelect renders a real select with its options and keeps the selected value", () => {
  mount(
    <NativeSelect defaultValue="b" aria-label="Pick">
      <NativeSelectOption value="a">Alpha</NativeSelectOption>
      <NativeSelectOption value="b">Bravo</NativeSelectOption>
    </NativeSelect>
  )
  const select = document.querySelector("select")
  expect(select?.getAttribute("aria-label")).toBe("Pick")
  expect(select?.value).toBe("b")
  expect(Array.from(select?.options ?? []).map((o) => o.textContent)).toEqual([
    "Alpha",
    "Bravo",
  ])
})

test("NativeSelect puts className on the wrapper and passes the rest to the select", () => {
  mount(
    <NativeSelect className="marker-class" id="s" disabled>
      <NativeSelectOption value="a">Alpha</NativeSelectOption>
    </NativeSelect>
  )
  const wrapper = document.querySelector('[data-slot="native-select-wrapper"]')
  expect(wrapper?.classList.contains("marker-class")).toBe(true)
  const select = document.querySelector("select")
  expect(select?.id).toBe("s")
  expect(select?.disabled).toBe(true)
  expect(select?.classList.contains("marker-class")).toBe(false)
})

test("NativeSelect size reaches the wrapper and the select", () => {
  mount(
    <NativeSelect size="sm">
      <NativeSelectOption value="a">Alpha</NativeSelectOption>
    </NativeSelect>
  )
  expect(
    document
      .querySelector('[data-slot="native-select-wrapper"]')
      ?.getAttribute("data-size")
  ).toBe("sm")
  expect(document.querySelector("select")?.getAttribute("data-size")).toBe("sm")
})

test("NativeSelectOptGroup groups options under its label", () => {
  mount(
    <NativeSelect>
      <NativeSelectOptGroup label="Calendars">
        <NativeSelectOption value="a">Alpha</NativeSelectOption>
      </NativeSelectOptGroup>
    </NativeSelect>
  )
  const group = document.querySelector("optgroup")
  expect(group?.label).toBe("Calendars")
  expect(group?.querySelector("option")?.value).toBe("a")
})
