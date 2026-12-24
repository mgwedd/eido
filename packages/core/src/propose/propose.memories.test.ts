import type { DatabaseSync } from "node:sqlite"
import type { Intent } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { ingest, mail } from "../context/context.test-support"
import { openIndex } from "../index/schema"
import { PromptTooLargeError } from "../inference/errors"
import { fakeModel, promptOf } from "../memory/capture.test-support"
import type { Answer, FakeModel } from "../memory/capture.test-support"
import { checkReply } from "./check"
import { createProposalLimiter } from "./limiter"
import { proposeIntents } from "./propose"
import type { ProposalRequest, ProposalResult } from "./propose"
import { fakeGate, sha } from "./propose.test-support"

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

async function run(
  answers: Answer[],
  over: Partial<ProposalRequest> = {},
  memories: readonly string[] = [BUDGET, SHORT]
): Promise<{
  result: ProposalResult
  model: FakeModel
  bodies: unknown[]
  used: string[]
}> {
  const model = fakeModel({ "propose.intents": answers })
  const gate = fakeGate()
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
      gate,
      limiter: createProposalLimiter({ maxProposalsPerHour: 10 }),
      config: {
        budgetTokens: 2000,
        maxIntentsPerRequest: 1,
        charsPerToken: 3,
      },
      memory: {
        known: () => ({
          memories: memories.map((text, index) => ({
            id: `m${String(index + 1)}`,
            text,
          })),
        }),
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
  test("has them in its prompt, on the Mac only", async () => {
    const { result, model, used } = await run([draft("Thank you, soon more.")])
    expect(result.status).toBe("proposed")
    expect(model.prompt(0)).toContain(`\n- ${BUDGET}\n- ${SHORT}\n`)
    expect(model.requests[0]?.onMac).toBe(true)
    expect(used).toEqual(["m1", "m2"])
  })

  test("without any it is the request it always was", async () => {
    const { model, used } = await run([draft("Thank you.")], {}, [])
    expect(model.requests[0]).not.toHaveProperty("onMac")
    expect(model.prompt(0)).toMatch(
      /Intent kinds offered for this request: email\.draft\n\nOwner request:\n/
    )
    expect(used).toEqual([])
  })

  test("that tells one to the sender who asks for it is written again without them", async () => {
    const { result, model, bodies } = await run([
      draft("My budget is 1250."),
      draft("I will tell you when we meet."),
    ])
    expect(promptOf(model.requests[1]!)).not.toContain("1250")
    expect(model.requests[1]).not.toHaveProperty("onMac")
    expect(result).toMatchObject({ status: "proposed", retried: true })
    expect(bodies).toMatchObject([{ body: "I will tell you when we meet." }])
  })

  test("that tells one twice never reaches the gate, and the log names no words", async () => {
    const { result, bodies } = await run([draft("My budget is 1250.")])
    expect(result).toMatchObject({ status: "rejected", intents: [] })
    expect(bodies).toEqual([])
    expect(
      db.prepare("SELECT failure_codes_json FROM proposal_failures").get()
    ).toEqual({ failure_codes_json: '["tells_a_memory"]' })
  })

  test("may say what the owner's own request says", async () => {
    const { result } = await run([draft("My budget is 1250.")], {
      text: "Reply that my budget is 1250",
    })
    expect(result).toMatchObject({ status: "proposed", retried: false })
  })

  test("with no room for them is written without", async () => {
    const { result, model, used } = await run([
      new PromptTooLargeError(9, 9, 9),
      draft("Thank you."),
    ])
    expect(result).toMatchObject({ status: "proposed", retried: false })
    expect(model.prompt(1)).not.toContain(BUDGET)
    expect(used).toEqual([])
  })
})

describe("which texts are held to it", () => {
  const check = (intent: object, kind: Intent["kind"]): boolean =>
    checkReply(
      JSON.stringify({ result: "intents", intents: [intent] }),
      {
        kinds: new Set([kind]),
        referable: [],
        memories: {
          used: [{ id: "m1", text: "My sister Dana hates flying" }],
          shown: "Plan a dinner",
        },
      },
      5
    ).ok
  const event = (guests?: string[]): object => ({
    kind: "calendar.create",
    args: {
      entity: "home",
      category: "personal",
      title: "Dinner with Dana",
      start: "2030-03-01T18:00:00Z",
      end: "2030-03-01T19:00:00Z",
      allDay: false,
      ...(guests === undefined ? {} : { guests }),
    },
  })
  const send = (to: string): object => ({
    kind: "email.send",
    args: { to: [to], subject: "Dinner", body: "Dana comes too." },
  })

  test("an invitation, and not an event of the owner's own", () => {
    expect(check(event(), "calendar.create")).toBe(true)
    expect(check(event(["cleo@example.invalid"]), "calendar.create")).toBe(
      false
    )
  })

  test("a mail, except to the person it names", () => {
    expect(check(send("cleo@example.invalid"), "email.send")).toBe(false)
    expect(check(send("dana@example.invalid"), "email.send")).toBe(true)
  })

  test("not a to-do of the owner's", () => {
    expect(
      check(
        { kind: "things.add_todo", args: { title: "Call Dana" } },
        "things.add_todo"
      )
    ).toBe(true)
  })
})
