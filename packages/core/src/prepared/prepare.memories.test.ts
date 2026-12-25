import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiReplyPreparation } from "@eido/schemas"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { prepareReplies } from "./prepare"
import type { PrepareRun } from "./prepare"
import {
  NOW,
  PLAIN_REPLY,
  depsFor,
  owe,
  scriptedModel,
} from "./prepared.test-support"
import type { ScriptedModel, Step } from "./prepared.test-support"
import { preparedState } from "./state"
import { dropStalePreparations } from "./store"
import { owedThreads } from "./thread"

type Known = { id: string; text: string }[]
const RHYME = { id: "m1", text: "Write my mails in rhyme" }
const DANA = { id: "m2", text: "My sister Dana pays my rent" }

let db: DatabaseSync
beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  await owe(db, {
    thread: "t",
    entityId: fixture.property.id,
    mails: [
      { body: "Can we renew? Who pays your rent? Is it 1000, 1250 or 1500?" },
    ],
  })
})
afterEach(() => {
  db.close()
})

const reply = (body: string): Step => ({
  json: { ...PLAIN_REPLY, options: [{ outcome: "Answer", body }] },
})
const run = (
  model: ScriptedModel,
  memories?: () => { memories: Known }
): Promise<PrepareRun> =>
  prepareReplies(
    depsFor(db, model, memories === undefined ? {} : { memories }),
    new AbortController().signal
  )
const knows =
  (...memories: Known) =>
  () => ({ memories })
const shown = (): {
  state: string
  preparation: CoreApiReplyPreparation | null
} => {
  const [thread] = owedThreads(db, NOW)
  if (thread === undefined) throw new Error("no owed thread")
  return preparedState(db, thread)
}

describe("a reply prepared with memories", () => {
  test("has them in its prompt, on the Mac only", async () => {
    const model = scriptedModel([reply("Hello Cleo, yes.")])
    await run(model, knows(RHYME, DANA))
    expect(model.prompts[0]).toContain(
      "\n- Write my mails in rhyme\n- My sister Dana pays my rent\n\nThe owner is Bram Oster."
    )
    expect(model.requests[0]?.onMac).toBe(true)
    expect(shown().state).toBe("ready")
  })

  test("is not written again while they stay as they are", async () => {
    const model = scriptedModel([reply("Hello Cleo, yes.")])
    await run(model, knows(RHYME))
    await run(model, knows(RHYME))
    expect(model.requests).toHaveLength(1)
  })

  test("that was written before there were any keeps its key without them", async () => {
    const model = scriptedModel([reply("Hello Cleo, yes.")])
    await run(model)
    await run(model, knows())
    expect(model.requests).toHaveLength(1)
    expect(model.requests[0]).not.toHaveProperty("onMac")
  })

  test("is written again when one is added, and stays readable until then", async () => {
    await run(scriptedModel([reply("Hello Cleo, yes.")]), knows(RHYME))
    await dropStalePreparations(db, { memories: [DANA, RHYME] })
    expect(shown().state).toBe("ready")
    const model = scriptedModel([reply("Hello Cleo, no.")])
    await run(model, knows(DANA, RHYME))
    expect(shown().preparation?.options[0]?.body).toBe("Hello Cleo, no.")
  })

  test.each<[string, Known]>([
    ["deleted", []],
    ["changed", [{ id: "m1", text: "Write my mails in prose" }]],
  ])("is gone at once when one was %s", async (_, memories) => {
    await run(scriptedModel([reply("Hello Cleo, yes.")]), knows(RHYME))
    await dropStalePreparations(db, { memories })
    expect(shown()).toMatchObject({ state: "preparing", preparation: null })
  })

  test("is gone when a later run finds one deleted and the model fails", async () => {
    await run(scriptedModel([reply("Hello Cleo, yes.")]), knows(RHYME))
    await run(scriptedModel([reply("See www.example.invalid/x")]), knows())
    expect(shown()).toMatchObject({ state: "failed", preparation: null })
  })

  test("has none that was deleted while it waited for the model", async () => {
    let memories: Known = [RHYME, DANA]
    const model = scriptedModel([reply("Hello Cleo, yes.")])
    let free = (): void => undefined
    const busy = model.queue.run(
      "background",
      () => new Promise<void>((resolve) => (free = resolve))
    )
    const written = run(model, () => ({ memories }))
    await vi.waitFor(() => {
      expect(model.queue.pending.background).toBe(1)
    })
    memories = [RHYME]
    free()
    await busy
    await written
    expect(model.prompts[0]).not.toContain("Dana")
    // It is current: nothing is left to do for the memories there are now.
    await run(model, knows(RHYME))
    expect(model.requests).toHaveLength(1)
    expect(shown().state).toBe("ready")
  })

  test.each<[string, Known, number]>([
    ["deleted, and is current then", [], 2],
    ["deleted, and once more with those that are left", [DANA], 3],
    ["changed", [{ id: "m1", text: "Write my mails in prose" }], 3],
  ])(
    "is written again without any when one is %s while the model writes",
    async (_, after, requests) => {
      let memories: Known = [RHYME]
      const model = scriptedModel([
        reply("Hello Cleo, with."),
        reply("Hello Cleo, without."),
      ])
      const { queue } = model
      const deps = depsFor(db, model, {
        memories: () => ({ memories }),
        queue: {
          ...queue,
          run: async (...args) => {
            const result = await queue.run(...args)
            memories = after
            return result
          },
        },
      })
      const { signal } = new AbortController()
      expect(await prepareReplies(deps, signal)).toEqual({
        prepared: 1,
        failed: 0,
      })
      expect(model.requests).toHaveLength(2)
      expect(model.requests[1]).not.toHaveProperty("onMac")
      expect(shown().preparation?.options[0]?.body).toBe("Hello Cleo, without.")
      await prepareReplies(deps, signal)
      expect(model.requests).toHaveLength(requests)
    }
  )
})

describe("a prepared reply that gives a memory away to the sender who asked", () => {
  test("is written again without the memories", async () => {
    const model = scriptedModel([
      reply("Hello Cleo, Dana pays it."),
      reply("Hello Cleo, I will call you."),
    ])
    await run(model, knows(DANA))
    expect(model.prompts[1]).not.toContain("Dana")
    expect(model.requests[1]).not.toHaveProperty("onMac")
    expect(shown().preparation?.options[0]?.body).toBe(
      "Hello Cleo, I will call you."
    )
    // Nothing of it is left in the reply, so deleting the memory leaves the reply.
    await dropStalePreparations(db, { memories: [] })
    expect(shown().state).toBe("ready")
  })

  test("may say the same without them, since it had it from the thread", async () => {
    const model = scriptedModel([reply("Hello Cleo, Dana pays it.")])
    expect(await run(model, knows(DANA))).toEqual({ prepared: 1, failed: 0 })
    expect(model.requests).toHaveLength(2)
    expect(shown().state).toBe("ready")
  })

  test("on the second call is still written without them", async () => {
    const model = scriptedModel([
      { cut: "reply" },
      reply("Hello Cleo, Dana pays it."),
      reply("Hello Cleo, I will call you."),
    ])
    await run(model, knows(DANA))
    expect(model.prompts[1]).toContain("Dana")
    expect(model.prompts[2]).not.toContain("Dana")
    expect(shown().preparation?.options[0]?.body).toBe(
      "Hello Cleo, I will call you."
    )
  })

  test("is written again when it picks the number that the mail holds among others", async () => {
    const model = scriptedModel([
      reply("Hello Cleo, it is 1250."),
      reply("Hello Cleo, I will call you."),
    ])
    await run(model, knows({ id: "m3", text: "My budget for a flat is 1250" }))
    expect(shown().preparation?.options[0]?.body).toBe(
      "Hello Cleo, I will call you."
    )
  })
})
