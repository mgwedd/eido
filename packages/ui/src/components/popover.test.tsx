// @vitest-environment happy-dom
import { afterEach, expect, test } from "vitest"
import { cleanup, mount } from "../test-utils"
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "./popover"

afterEach(cleanup)

test("an open popover is a dialog named and described by its own parts", () => {
  mount(
    <Popover defaultOpen>
      <PopoverTrigger>Date</PopoverTrigger>
      <PopoverContent>
        <PopoverHeader>
          <PopoverTitle>Pick a day</PopoverTitle>
          <PopoverDescription>Both days count</PopoverDescription>
        </PopoverHeader>
      </PopoverContent>
    </Popover>
  )
  const popup = document.querySelector('[data-slot="popover-content"]')
  const text = (attribute: string) =>
    document.getElementById(popup?.getAttribute(attribute) ?? "")?.textContent
  expect(popup?.getAttribute("role")).toBe("dialog")
  expect(text("aria-labelledby")).toBe("Pick a day")
  expect(text("aria-describedby")).toBe("Both days count")
})
