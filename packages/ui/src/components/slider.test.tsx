// @vitest-environment happy-dom
import { act, useState } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { cleanup, mount } from "../test-utils"
import { Slider } from "./slider"

afterEach(cleanup)

function input(): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>('input[type="range"]')
  if (found === null) throw new Error("no range input")
  return found
}

function press(key: string) {
  act(() => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
  })
}

function Controlled({ onChange }: { onChange: (value: number) => void }) {
  const [value, setValue] = useState(2)
  return (
    <Slider
      aria-label="Main dial"
      valueText={`step ${String(value)}`}
      min={0}
      max={5}
      value={value}
      onValueChange={(next) => {
        setValue(next)
        onChange(next)
      }}
    />
  )
}

test("the native range input carries the label, the limits and the value in words", () => {
  mount(<Controlled onChange={() => undefined} />)
  expect(input().getAttribute("aria-label")).toBe("Main dial")
  expect(input().getAttribute("aria-valuetext")).toBe("step 2")
  expect(input().min).toBe("0")
  expect(input().max).toBe("5")
})

test("arrow keys step it, and Home and End go to the ends", () => {
  const seen = vi.fn()
  mount(<Controlled onChange={seen} />)
  press("ArrowRight")
  press("End")
  press("Home")
  expect(seen.mock.calls.map(([value]: number[]) => value)).toEqual([3, 5, 0])
  expect(input().getAttribute("aria-valuetext")).toBe("step 0")
})

test("a disabled slider disables its input, so neither keys nor a pointer reach it", () => {
  mount(<Slider aria-label="Off" value={10} disabled />)
  expect(input().disabled).toBe(true)
})
