import { describe, expect, it } from "vitest"
import { READ_AGAIN_MS, createEarlyWork } from "./early"

/** Work that ends when told to, or rejects when it is cut off. */
function held() {
  const begun: AbortSignal[] = []
  const ends: (() => void)[] = []
  const work = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      begun.push(signal)
      ends.push(resolve)
      signal.addEventListener("abort", () => {
        reject(new Error("cut off"))
      })
    })
  return { begun, work, end: () => ends.at(-1)?.() }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))

describe("createEarlyWork", () => {
  it("runs once for an app opened again, until some minutes after it ended", async () => {
    let time = 0
    const { begun, work, end } = held()
    const early = createEarlyWork(work, () => time)
    early.opened()
    early.opened()
    await settle()
    early.opened()
    await settle()
    expect(begun).toHaveLength(1)
    end()
    await settle()
    time = READ_AGAIN_MS - 1
    early.opened()
    await settle()
    expect(begun).toHaveLength(1)
    time = READ_AGAIN_MS
    early.opened()
    await settle()
    expect(begun).toHaveLength(2)
  })

  it("is cut off by what the owner asks for, waits until that ends, and runs again then", async () => {
    const { begun, work } = held()
    const early = createEarlyWork(work)
    early.opened()
    await settle()
    let answer: (text: string) => void = () => undefined
    const asked = early.first(
      (question: string) =>
        new Promise<string>((resolve) => {
          answer = (text) => {
            resolve(`${question} ${text}`)
          }
        })
    )("Why?")
    expect(begun[0]?.aborted).toBe(true)
    await settle()
    early.opened()
    await settle()
    expect(begun).toHaveLength(1)
    answer("Because.")
    expect(await asked).toBe("Why? Because.")
    early.opened()
    await settle()
    expect(begun).toHaveLength(2)
  })

  it("runs again after a question that failed", async () => {
    const { begun, work } = held()
    const early = createEarlyWork(work)
    await expect(
      early.first(() => Promise.reject(new Error("no model")))()
    ).rejects.toThrow("no model")
    early.opened()
    await settle()
    expect(begun).toHaveLength(1)
  })

  it("drops work that fails, whether it throws or rejects, and stops what runs when told to", async () => {
    const early = createEarlyWork(() => Promise.reject(new Error("no model")))
    early.opened()
    early.start(() => {
      throw new Error("no database")
    })
    const { begun, work } = held()
    early.start(work)
    await settle()
    expect(begun[0]?.aborted).toBe(false)
    early.stop()
    expect(begun[0]?.aborted).toBe(true)
    await settle()
  })
})
