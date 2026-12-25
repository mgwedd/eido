import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  findDetails,
  findNames,
  restoreAnswer,
  saveClean,
} from "@/lib/clean/api"
import { READ_LIMIT_MS } from "@/lib/traced-fetch"

// A Mac that is asleep takes a request and says nothing.
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal(
    "fetch",
    (_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        signal?.addEventListener("abort", () => {
          reject(new TypeError("no answer", { cause: signal.reason }))
        })
      })
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test("gives up on finding and restoring when the Mac says nothing", async () => {
  const found = findDetails({ text: "I owe $20" })
  const restored = restoreAnswer({ text: "Pay [Amount WXV1]" })
  await vi.advanceTimersByTimeAsync(READ_LIMIT_MS)
  expect(await found).toEqual({ kind: "unreachable" })
  expect(await restored).toEqual({ kind: "unreachable" })
})

test("waits longer for the names than the local model takes, then goes on without", async () => {
  let names: unknown = "waiting"
  void findNames("Ask Dana", new AbortController().signal).then((answer) => {
    names = answer
  })
  await vi.advanceTimersByTimeAsync(25_000)
  expect(names).toBe("waiting")
  await vi.advanceTimersByTimeAsync(10_000)
  expect(names).toBeUndefined()
})

test("never gives up on saving, which would hide whether it was saved", async () => {
  let saved: unknown = "waiting"
  void saveClean({ letters: "WXV", days: 7, items: [] }).then((outcome) => {
    saved = outcome
  })
  await vi.advanceTimersByTimeAsync(10 * READ_LIMIT_MS)
  expect(saved).toBe("waiting")
})
