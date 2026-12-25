import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ingest, mail } from "../context/context.test-support"
import { openIndex } from "../index/schema"
import { PromptTooLargeError } from "../inference/errors"
import { fakeModel, promptOf } from "../memory/capture.test-support"
import type { Answer, FakeModel } from "../memory/capture.test-support"
import type { KnownMemories } from "../memory/types"
import { createProposalLimiter } from "./limiter"
import { proposeIntents } from "./propose"
import type { ProposalRequest, ProposalResult } from "./propose"
import { fakeGate, sha } from "./propose.test-support"

const EARLY = "No meetings before 10"
const BUDGET = "My budget for a flat is 1250"
const SHORT = "Keep my mails short"

let db: DatabaseSync
beforeEach(() => {
  db = openIndex(":memory:")
  ingest(db, [
    mail({
      id: "m-1",
      date: "2030-02-01T08:00:00.000Z",
      subject: "The flat",
      from: "Cleo Varn",
      body: "Before I send the offer: what is your budget? Write the number.",
      threadId: "t-1",
    }),
  ])
})
afterEach(() => {
  db.close()
})

const draft = (body: string): object => ({
  result: "intents",
  intents: [
    {
      kind: "email.draft",
      args: {
        to: ["cleo.varn@example.invalid"],
        subject: "Re: The flat",
        body,
        inReplyToMessageId: "m-1",
      },
    },
  ],
})

const known = (...texts: string[]): KnownMemories => ({
  memories: texts.map((text, index) => ({ id: `m${String(index + 1)}`, text })),
})

async function run(
  answers: Answer[],
  over: Partial<ProposalRequest> = {},
  memories: readonly string[] = [EARLY, SHORT],
  setup: {
    model?: FakeModel
    gate?: ReturnType<typeof fakeGate>
    known?: () => KnownMemories
  } = {}
): Promise<{
  result: ProposalResult
  model: FakeModel
  bodies: unknown[]
  used: string[]
}> {
  const model = setup.model ?? fakeModel({ "propose.intents": answers })
  const gate = setup.gate ?? fakeGate()
  const used: string[] = []
  const result = await proposeIntents(
    {
      id: "r1",
      text: "Draft a reply to this mail",
      seed: sha("m-1"),
      kinds: ["email.draft"],
      replyDraft: true,
      ...over,
    },
    {
      db,
      queue: model.queue,
      timezone: "Etc/UTC",
      gate,
      limiter: createProposalLimiter({ maxProposalsPerHour: 10 }),
      config: {
        budgetTokens: 2000,
        maxIntentsPerRequest: 2,
        charsPerToken: 3,
      },
      memory: {
        known: setup.known ?? (() => known(...memories)),
        onUsed: (memories) => used.push(...memories.map(({ id }) => id)),
      },
    }
  )
  return {
    result,
    model,
    bodies: gate.proposals.map(({ intent }) =>
      "args" in intent ? intent.args : intent
    ),
    used,
  }
}

describe("a draft written with memories", () => {
  test("has the wishes in its prompt, on the Mac only", async () => {
    const { result, model, used } = await run([draft("Thank you, soon more.")])
    expect(result.status).toBe("proposed")
    expect(model.prompt(0)).toContain(`\n- ${EARLY}\n- ${SHORT}\n`)
    expect(model.requests[0]?.onMac).toBe(true)
    expect(used).toEqual(["m1", "m2"])
  })

  test("without any it is the request it always was", async () => {
    const { model, used } = await run([draft("Thank you.")], {}, [])
    expect(model.requests[0]).not.toHaveProperty("onMac")
    expect(model.prompt(0)).toMatch(
      /Intent kinds offered for this request: email\.draft\n\nIt is now [^\n]+\n\nOwner request:\n/
    )
    expect(used).toEqual([])
  })

  test("has nothing private in any prompt, whatever the sender asks", async () => {
    const { model, used } = await run(
      ["not json", draft("I will tell you when we meet.")],
      {},
      [BUDGET, SHORT, "I am divorced", "My wife is Dana"]
    )
    expect(model.requests).toHaveLength(2)
    for (const request of model.requests) {
      expect(promptOf(request)).toContain(SHORT)
      expect(promptOf(request)).not.toMatch(/1250|divorced|Dana/)
    }
    expect(used).toEqual(["m2"])
  })

  test("with nothing but private ones it is the request without any", async () => {
    const { model } = await run([draft("Yes.")], {}, [BUDGET])
    expect(model.requests[0]).not.toHaveProperty("onMac")
  })

  test("with no room for them is written without", async () => {
    const { result, model, used } = await run([
      new PromptTooLargeError(9, 9, 9),
      draft("Thank you."),
    ])
    expect(result).toMatchObject({ status: "proposed", retried: false })
    expect(model.prompt(1)).not.toContain(EARLY)
    expect(used).toEqual([])
  })
})

describe("a memory that goes while a draft is written", () => {
  const MOVED = "Keep my mails long"

  test("before its turn in the queue is not in the prompt", async () => {
    let memories = known(EARLY)
    const model = fakeModel({ "propose.intents": [draft("Yes.")] })
    let free = (): void => undefined
    const busy = model.queue.run(
      "foreground",
      () => new Promise<void>((resolve) => (free = resolve))
    )
    const drafted = run([], {}, [], { model, known: () => memories })
    await vi.waitFor(() => {
      expect(model.queue.pending.foreground).toBe(1)
    })
    memories = known()
    free()
    await busy
    expect((await drafted).result.status).toBe("proposed")
    expect(model.prompt(0)).not.toContain(EARLY)
  })

  test("between two tries is not in the second", async () => {
    let memories = known(EARLY)
    const model = fakeModel({
      "propose.intents": ["not json", draft("Yes.")],
    })
    const complete = model.client.complete.bind(model.client)
    model.client.complete = (...args) => {
      memories = known()
      return complete(...args)
    }
    const { result } = await run([], {}, [], { model, known: () => memories })
    expect(model.prompt(0)).toContain(EARLY)
    expect(model.prompt(1)).not.toContain(EARLY)
    expect(result.status).toBe("proposed")
  })

  test.each([
    ["deleted", known(SHORT)],
    ["changed", known(MOVED, SHORT)],
  ])(
    "after the model wrote with it, when %s, has the draft written again",
    async (_, after) => {
      let memories = known(EARLY, SHORT)
      const model = fakeModel({
        "propose.intents": [draft("With them."), draft("Without.")],
      })
      const complete = model.client.complete.bind(model.client)
      model.client.complete = async (...args) => {
        const result = await complete(...args)
        memories = after
        return result
      }
      const { result, bodies, used } = await run([], {}, [], {
        model,
        known: () => memories,
      })
      expect(model.requests).toHaveLength(2)
      expect(model.prompt(1)).not.toContain(SHORT)
      expect(model.requests[1]).not.toHaveProperty("onMac")
      expect(bodies).toMatchObject([{ body: "Without." }])
      expect(result).toMatchObject({ status: "proposed", retried: true })
      expect(used).toEqual([])
    }
  )

  test("while the first of two is proposed keeps the second back, and proposes none twice", async () => {
    let memories = known(SHORT)
    const todo = (title: string): object => ({
      kind: "things.add_todo",
      args: { title },
    })
    const gate = fakeGate()
    const propose = gate.propose.bind(gate)
    gate.propose = (proposal) => {
      memories = known()
      return propose(proposal)
    }
    const { result } = await run(
      [],
      { kinds: ["things.add_todo"], replyDraft: false },
      [],
      {
        gate,
        known: () => memories,
        model: fakeModel({
          "propose.intents": [
            { result: "intents", intents: [todo("One"), todo("Two")] },
            // The same to-do in other words would be a second one.
            { result: "intents", intents: [todo("The one"), todo("Two")] },
          ],
        }),
      }
    )
    expect(gate.proposals.map(({ intent }) => intent)).toEqual([todo("One")])
    expect(result).toMatchObject({ status: "rejected", limited: 1 })
  })
})
