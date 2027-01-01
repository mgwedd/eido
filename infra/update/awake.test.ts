import { expect, it } from "vitest"

import { awakeClock, waitAwake } from "./awake.ts"

const clockOf = (steps: (ms: number) => number) => {
  let now = 1_000
  const slept: number[] = []
  return {
    slept,
    now: () => now,
    set: (value: number) => {
      now = value
    },
    sleep: (ms: number) => {
      slept.push(ms)
      now += steps(ms)
      return Promise.resolve()
    },
  }
}

it("counts the time between two looks, but not hours of sleep or a clock set back", () => {
  const wall = clockOf((ms) => ms)
  const awake = awakeClock(wall)
  const start = awake.now()
  wall.set(3_000)
  expect(awake.now() - start).toBe(2_000)
  wall.set(3_000 + 8 * 60 * 60_000)
  expect(awake.now() - start).toBe(17_000)
  wall.set(0)
  expect(awake.now() - start).toBe(17_000)
})

it("waits until it is so, or until the Mac was awake for the limit", async () => {
  const wall = clockOf((ms) => ms)
  let asked = 0
  expect(
    await waitAwake(wall, 10_000, 500, () => Promise.resolve(++asked === 3))
  ).toBe(true)
  expect(wall.slept).toEqual([500, 500])

  const never = clockOf((ms) => ms)
  expect(await waitAwake(never, 2_000, 500, () => Promise.resolve(false))).toBe(
    false
  )
  expect(never.slept).toHaveLength(4)

  // Each sleep takes five hours, and still it asks as often as in ten awake minutes.
  const lid = clockOf(() => 5 * 60 * 60_000)
  await waitAwake(lid, 600_000, 500, () => Promise.resolve(false))
  expect(lid.slept).toHaveLength(40)
})
