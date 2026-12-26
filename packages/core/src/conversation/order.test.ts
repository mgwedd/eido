import { describe, expect, test } from "vitest"
import { createConversationOrder } from "./order"

const never = new AbortController().signal

/** Work that ends when it is told to, and notes when it starts and ends. */
function step(seen: string[], name: string) {
  let end: () => void = () => undefined
  const ended = new Promise<void>((resolve) => (end = resolve))
  return {
    end,
    work: async () => {
      seen.push(`${name} starts`)
      await ended
      seen.push(`${name} ends`)
      return name
    },
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

describe("the questions of one conversation", () => {
  test("are answered one after another, and those of another go on beside them", async () => {
    const inOrder = createConversationOrder()
    const seen: string[] = []
    const first = step(seen, "first")
    const second = step(seen, "second")
    const other = step(seen, "other")
    const all = [
      inOrder("c1", never, first.work),
      inOrder("c1", never, second.work),
      inOrder("c2", never, other.work),
    ]
    second.end()
    other.end()
    await settle()
    expect(seen).toEqual(["first starts", "other starts", "other ends"])
    first.end()
    expect(await Promise.all(all)).toEqual(["first", "second", "other"])
    expect(seen.slice(3)).toEqual([
      "first ends",
      "second starts",
      "second ends",
    ])
  })

  test("a failed one does not hold the next", async () => {
    const inOrder = createConversationOrder()
    const failed = inOrder("c1", never, () => Promise.reject(new Error("down")))
    const next = inOrder("c1", never, () => Promise.resolve("next"))
    await expect(failed).rejects.toThrow("down")
    await expect(next).resolves.toBe("next")
  })

  test("one stopped while it waits never runs, and the one after it still waits for the first", async () => {
    const inOrder = createConversationOrder()
    const seen: string[] = []
    const first = step(seen, "first")
    const running = inOrder("c1", never, first.work)
    const stop = new AbortController()
    const stopped = inOrder("c1", stop.signal, step(seen, "stopped").work)
    stop.abort()
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" })
    const third = step(seen, "third")
    third.end()
    const last = inOrder("c1", never, third.work)
    await settle()
    expect(seen).toEqual(["first starts"])
    first.end()
    await Promise.all([running, last])
    expect(seen).toEqual([
      "first starts",
      "first ends",
      "third starts",
      "third ends",
    ])
  })
})
