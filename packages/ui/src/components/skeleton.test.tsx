// @vitest-environment happy-dom
import { afterEach, expect, test } from "vitest"
import { cleanup, mount } from "../test-utils"
import { Skeleton } from "./skeleton"

afterEach(cleanup)

test("Skeleton pulses, and stops pulsing when the viewer asks for reduced motion", () => {
  mount(<Skeleton className="h-8 w-24" />)
  const block = document.querySelector('[data-slot="skeleton"]')
  expect(block?.classList.contains("animate-pulse")).toBe(true)
  expect(block?.classList.contains("motion-reduce:animate-none")).toBe(true)
})

test("Skeleton keeps the size classes a page gives it", () => {
  mount(<Skeleton className="h-8 w-24" />)
  const block = document.querySelector('[data-slot="skeleton"]')
  expect(block?.classList.contains("h-8")).toBe(true)
  expect(block?.classList.contains("w-24")).toBe(true)
})
