import { expect, describe, test, vi } from "vitest"
import { validateCoreApiAskResponse } from "@eido/schemas"
import type { CoreApiRoutineDraft } from "@eido/schemas"
import { fakeModel } from "../access/access.test-support"
import { openIndex } from "../index/schema"
import { routine as made } from "../routines/routines.test-support"
import { ask } from "./ask"
import { ROUTINE_ANSWER, ROUTINE_OPEN_ANSWER, asksForRoutine } from "./routine"
import type { AskRole } from "./types"

describe("a sentence that may ask for a routine", () => {
  test.each([
    "every month on the 1st email my landlord that the rent goes out on the 5th",
    "Every other Friday remind me to water the plants",
    "Send me a summary of my mail each weekday at 8",
    "On Mondays, check whether the tax office wrote",
    "Look up new invoices weekly",
    "When Rowan answers my mail, add a to-do",
    "Whenever a mail from the school arrives, tell me what it says",
    "3 days before a bill is due add a to-do every time",
    "Can you email Rowan on the 1st of each month?",
    "Each quarter, prepare a note to my accountant",
  ])("%s", (sentence) => {
    expect(asksForRoutine(sentence)).toBe(true)
  })

  test.each([
    "What do I pay every month?",
    "When did Rowan answer my mail?",
    "How often does the school send mail each week?",
    "Did anything come in from Rowan every day?",
    "Email Rowan that I will be late",
    "Add a to-do for Monday",
    "Is the rent due each month?",
    "thanks, every day is better with you",
  ])("not: %s", (sentence) => {
    expect(asksForRoutine(sentence)).toBe(false)
  })
})

const SENTENCE = "Every month on the 1st email Rowan the rent note"

function turn(
  sentence: string,
  drafted: CoreApiRoutineDraft,
  role: AskRole = "owner"
) {
  const routine = vi.fn(() => Promise.resolve(drafted))
  const model = fakeModel({
    reply: ({ kind }) =>
      kind === "ask.route"
        ? JSON.stringify({ route: "chat", topic: "general" })
        : JSON.stringify({ terms: ["rent"], wants: "find" }),
  })
  const result = ask(sentence, {
    db: openIndex(":memory:"),
    queue: model.queue,
    budgetTokens: 3_000,
    timezone: "America/New_York",
    settings: {
      role,
      toolkit: () => {
        throw new Error("settings mode is not expected")
      },
    },
    routing: { routine },
  })
  return { result, routine, model }
}

describe("in the chat", () => {
  test("is answered with the card, in words of code that promise nothing", async () => {
    const { result, model } = turn(SENTENCE, { routine: made() })
    const answer = await result
    expect(answer).toMatchObject({
      status: "answered",
      answer: ROUTINE_ANSWER,
      route: "propose",
      routine: { routine: made() },
      citations: [],
    })
    expect(validateCoreApiAskResponse(answer).ok).toBe(true)
    expect(answer.answer).not.toMatch(/saved|created|turned on\b/)
    expect(model.requests).toEqual([])
    const open = await turn(SENTENCE, {
      routine: made(),
      needs: [{ what: "to", step: 0 }],
    }).result
    expect(open.answer).toBe(ROUTINE_OPEN_ANSWER)
  })

  test("that says none after all is handled as any other", async () => {
    const { result, routine, model } = turn(SENTENCE, {})
    expect(await result).not.toHaveProperty("routine")
    expect(routine).toHaveBeenCalledTimes(1)
    expect(model.requests[0]?.kind).toBe("ask.route")
  })

  test("goes before a word of the settings in it", async () => {
    const { result } = turn(
      "Every month remind me to look at my connectors settings",
      { routine: made() }
    )
    expect((await result).routine).toEqual({ routine: made() })
  })

  test("invariant: is no card for the assistant role, and none for a secret", async () => {
    const other = turn(SENTENCE, { routine: made() }, "assistant")
    expect(await other.result).not.toHaveProperty("routine")
    expect(other.routine).not.toHaveBeenCalled()
    const secret = turn(
      "Every month remind me to change the app password from abc to def",
      { routine: made() }
    )
    expect((await secret.result).answer).toMatch(
      /^Secrets never pass through the assistant/
    )
    expect(secret.routine).not.toHaveBeenCalled()
    expect(secret.model.requests).toEqual([])
  })
})
