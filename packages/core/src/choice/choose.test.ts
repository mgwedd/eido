import { describe, expect, it } from "vitest"
import { InferenceError, PromptTooLargeError } from "../inference/errors"
import { fence, toMaterial } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceRequest, ModelClient } from "../inference/types"
import { chooseOption, choiceRequest, readChoice } from "./choose"
import type { ChoiceOption } from "./choose"

const OPTIONS: ChoiceOption[] = [
  { value: "gmail-work", label: "Work (work@example.invalid)" },
  { value: "gmail-home", label: "Home (home@example.invalid)" },
  { value: "gmail-club", label: "Club (club@example.invalid)" },
]

/** A client that answers every request with `answer` (or throws it) and records what it was asked. */
function clientAnswering(answer: string | Error): {
  client: ModelClient
  asked: InferenceRequest[]
} {
  const asked: InferenceRequest[] = []
  return {
    asked,
    client: {
      complete(req) {
        asked.push(req)
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve({
              text: answer,
              estimatedPromptTokens: 0,
              reportedPromptTokens: 0,
              truncationSuspected: false,
              finishReason: "stop",
            })
      },
    },
  }
}

async function choose(
  answer: string | Error,
  extra: { options?: ChoiceOption[]; picked?: string } = {}
) {
  const { client, asked } = clientAnswering(answer)
  const outcome = await chooseOption(
    {
      question: "Which mail account sends this email?",
      request: "Email the club about Saturday",
      options: extra.options ?? OPTIONS,
      ...(extra.picked === undefined ? {} : { picked: extra.picked }),
    },
    createInferenceQueue(client)
  )
  return { outcome, asked }
}

describe("chooseOption", () => {
  it("keeps the model's suggestion when it names an option of the set", async () => {
    const { outcome, asked } = await choose('{"choice":"3"}')
    expect(outcome).toEqual({
      status: "chosen",
      value: "gmail-club",
      by: "model",
    })
    expect(asked.map((req) => req.kind)).toEqual(["choice.resolve"])
  })

  it("asks the owner when the model names a number outside the set", async () => {
    const { outcome } = await choose('{"choice":"4"}')
    expect(outcome).toEqual({ status: "ask", options: OPTIONS })
  })

  it("asks the owner when the model names an option by value instead of number", async () => {
    const { outcome } = await choose('{"choice":"gmail-club"}')
    expect(outcome).toEqual({ status: "ask", options: OPTIONS })
  })

  it("asks the owner when the model is unsure", async () => {
    const { outcome } = await choose('{"choice":"unsure"}')
    expect(outcome).toEqual({ status: "ask", options: OPTIONS })
  })

  it("asks the owner when the reply is not JSON", async () => {
    const { outcome } = await choose("the club account")
    expect(outcome).toEqual({ status: "ask", options: OPTIONS })
  })

  it("asks the owner when the model server cannot answer", async () => {
    const { outcome } = await choose(
      new InferenceError("unreachable", null, "connection refused")
    )
    expect(outcome).toEqual({ status: "ask", options: OPTIONS })
  })

  it("asks the owner when the prompt does not fit the context", async () => {
    const { outcome } = await choose(new PromptTooLargeError(9000, 9100, 8192))
    expect(outcome).toEqual({ status: "ask", options: OPTIONS })
  })

  it("lets any other error through", async () => {
    await expect(choose(new TypeError("bug"))).rejects.toThrow("bug")
  })

  it("takes the only option without asking the model", async () => {
    const [first] = OPTIONS
    if (first === undefined) throw new Error("fixture has options")
    const { outcome, asked } = await choose('{"choice":"unsure"}', {
      options: [first, { ...first, label: "repeat" }],
    })
    expect(outcome).toEqual({
      status: "chosen",
      value: "gmail-work",
      by: "only",
    })
    expect(asked).toEqual([])
  })

  it("has nothing to choose when no option is known", async () => {
    const { outcome, asked } = await choose('{"choice":"1"}', { options: [] })
    expect(outcome).toEqual({ status: "none" })
    expect(asked).toEqual([])
  })

  it("takes the owner's pick from the set without asking the model", async () => {
    const { outcome, asked } = await choose('{"choice":"1"}', {
      picked: "gmail-home",
    })
    expect(outcome).toEqual({
      status: "chosen",
      value: "gmail-home",
      by: "owner",
    })
    expect(asked).toEqual([])
  })

  it("asks again when the owner's pick is outside the set", async () => {
    const { outcome, asked } = await choose('{"choice":"1"}', {
      picked: "gmail-other",
    })
    expect(outcome).toEqual({ status: "ask", options: OPTIONS })
    expect(asked).toEqual([])
  })
})

describe("choiceRequest", () => {
  it("fences the option labels and the material, and limits the answer to the numbers and unsure", () => {
    const material = [
      fence(toMaterial("To: club@example.invalid", { source: "assistant" })),
    ]
    const req = choiceRequest(
      {
        question: "Which mail account sends this email?",
        request: "Email the club",
        options: OPTIONS,
        material,
      },
      OPTIONS
    )
    expect(req.kind).toBe("choice.resolve")
    expect(req.jsonSchema).toMatchObject({
      properties: { choice: { enum: ["1", "2", "3", "unsure"] } },
    })
    const [message] = req.messages
    const content = message?.content
    if (!Array.isArray(content)) throw new Error("content has fenced parts")
    const strings = content.filter((part) => typeof part === "string")
    // The labels are never written into the trusted text.
    expect(strings.join("")).not.toContain("club@example.invalid")
    expect(content.filter((part) => typeof part !== "string")).toHaveLength(2)
    expect(strings[0]).toContain("Email the club")
  })

  it("leaves the material section out when there is none", () => {
    const req = choiceRequest(
      { question: "Which?", request: "Email the club", options: OPTIONS },
      OPTIONS
    )
    const content = req.messages[0]?.content
    if (!Array.isArray(content)) throw new Error("content has fenced parts")
    expect(content).toHaveLength(2)
  })
})

describe("readChoice", () => {
  it.each([
    ['{"choice":"1"}', "gmail-work"],
    ['{"choice":"2"}', "gmail-home"],
    ['{"choice":"0"}', undefined],
    ['{"choice":"01"}', undefined],
    ['{"choice":1}', undefined],
    ['{"pick":"1"}', undefined],
    ["null", undefined],
    ['"1"', undefined],
  ])("reads %s as %s", (text, value) => {
    expect(readChoice(text, OPTIONS)?.value).toBe(value)
  })
})
