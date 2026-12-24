import { expect, it } from "vitest"

import type { Turn } from "./journal.ts"
import { waitForTurn } from "./turn.ts"

const start = async (turns: Turn[]) => {
  const log: string[] = []
  let slept = 0
  let recovered = 0
  await waitForTurn({
    turn: () => turns.shift() ?? "go",
    recover: () => {
      recovered++
    },
    sleep: (ms) => {
      slept += ms
      return Promise.resolve()
    },
    log: (line) => log.push(line),
  })
  return { log, slept, recovered }
}

it("starts at once when no update is on its way", async () => {
  expect(await start(["go"])).toEqual({ log: [], slept: 0, recovered: 0 })
})

it("finishes an update that was cut off, then waits until eido may start", async () => {
  const { log, slept, recovered } = await start([
    "recover",
    "wait",
    "wait",
    "recover",
    "go",
  ])
  expect(recovered).toBe(2)
  expect(slept).toBe(22_000)
  // The waiting is said once, not each second.
  expect(log.filter((line) => line.includes("waiting"))).toHaveLength(1)
})
