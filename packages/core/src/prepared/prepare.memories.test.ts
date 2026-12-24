import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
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
    mails: [{ body: "Can we renew? And who pays your rent?" }],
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

  test("is not stored when one is deleted while the model writes", async () => {
    let memories: Known = [RHYME]
    const model = scriptedModel([reply("Hello Cleo, yes.")])
    const { queue } = model
    await prepareReplies(
      {
        ...depsFor(db, model, { memories: () => ({ memories }) }),
        queue: {
          ...queue,
          run: async (...args) => {
            const result = await queue.run(...args)
            memories = []
            return result
          },
        },
      },
      new AbortController().signal
    )
    expect(model.requests).toHaveLength(1)
    expect(shown().preparation).toBeNull()
  })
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

  test("is not shown when it does so twice", async () => {
    const outcome = await run(
      scriptedModel([reply("Hello Cleo, Dana pays it.")]),
      knows(DANA)
    )
    expect(outcome).toEqual({ prepared: 0, failed: 1 })
    expect(shown()).toMatchObject({
      state: "failed",
      failure: { reason: "refused_by_checks" },
      preparation: null,
    })
  })
})
