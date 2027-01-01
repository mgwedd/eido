import { describe, expect, test } from "vitest"
import { ReplyRejectedError, checkReply, reasonOf } from "./reply"
import type { InferenceRequest } from "./types"

const PLAN = {
  type: "object",
  additionalProperties: false,
  required: ["terms", "wants"],
  properties: {
    terms: {
      type: "array",
      minItems: 1,
      maxItems: 2,
      items: { type: "string", minLength: 2, maxLength: 5 },
    },
    after: { type: "string", pattern: "^\\d{4}$" },
    count: { type: "integer", minimum: 1, maximum: 9 },
    share: { type: "number" },
    wants: { type: "string", enum: ["count", "find"] },
    flag: { type: "boolean" },
    nothing: { type: "null" },
    fixed: { const: 7 },
  },
}

/** Why a reply is refused, or undefined for one that can be used. */
function refusal(
  text: string,
  jsonSchema?: InferenceRequest["jsonSchema"]
): string | undefined {
  try {
    checkReply(
      {
        text,
        estimatedPromptTokens: 1,
        reportedPromptTokens: 1,
        truncationSuspected: false,
        finishReason: "stop",
      },
      {
        kind: "ask.route",
        system: "S",
        messages: [{ role: "user", content: "Q" }],
        ...(jsonSchema === undefined ? {} : { jsonSchema }),
      }
    )
    return undefined
  } catch (error) {
    if (error instanceof ReplyRejectedError) return error.code
    throw error
  }
}

describe("checkReply", () => {
  test("refuses an empty reply, with a schema or without", () => {
    expect(refusal(" \n")).toBe("empty_reply")
    expect(refusal("", PLAN)).toBe("empty_reply")
  })

  test("takes any text when the request has no schema, and only JSON when it has one", () => {
    expect(refusal("not json")).toBeUndefined()
    expect(refusal("not json", PLAN)).toBe("invalid_json")
  })

  test("leaves a pattern that is not a valid expression to the caller", () => {
    expect(refusal('"text"', { type: "string", pattern: "(" })).toBeUndefined()
  })

  test.each([
    [
      "a full valid reply",
      '{"terms":["ab"],"wants":"find","after":"2026","count":3,"share":0.5,"flag":true,"nothing":null,"fixed":7}',
    ],
    ["only the required fields", '{"terms":["ab","cdefg"],"wants":"count"}'],
  ])("keeps %s", (_name, text) => {
    expect(refusal(text, PLAN)).toBeUndefined()
  })

  test.each([
    ["a missing required field", '{"terms":["ab"]}'],
    ["an extra field", '{"terms":["ab"],"wants":"find","extra":1}'],
    ["a wrong type", '{"terms":"ab","wants":"find"}'],
    ["a value outside the enum", '{"terms":["ab"],"wants":"other"}'],
    ["too few items", '{"terms":[],"wants":"find"}'],
    ["too many items", '{"terms":["ab","cd","ef"],"wants":"find"}'],
    ["a string that is too short", '{"terms":["a"],"wants":"find"}'],
    ["a string that is too long", '{"terms":["abcdef"],"wants":"find"}'],
    [
      "a string that misses the pattern",
      '{"terms":["ab"],"wants":"find","after":"x"}',
    ],
    ["a number below the minimum", '{"terms":["ab"],"wants":"find","count":0}'],
    [
      "a number above the maximum",
      '{"terms":["ab"],"wants":"find","count":10}',
    ],
    [
      "a fraction where an integer is required",
      '{"terms":["ab"],"wants":"find","count":1.5}',
    ],
    [
      "a string where a boolean is required",
      '{"terms":["ab"],"wants":"find","flag":"yes"}',
    ],
    ["a value that is not null", '{"terms":["ab"],"wants":"find","nothing":0}'],
    [
      "a value that differs from const",
      '{"terms":["ab"],"wants":"find","fixed":8}',
    ],
    ["a top-level array", "[]"],
  ])("refuses %s", (_name, text) => {
    expect(refusal(text, PLAN)).toBe("schema_mismatch")
  })
})

describe("reasonOf", () => {
  test("gives a code or a name, never a message", () => {
    expect(reasonOf(new ReplyRejectedError("truncated"))).toBe("truncated")
    expect(reasonOf(new TypeError("about Ada Quill"))).toBe("TypeError")
    expect(reasonOf("about Ada Quill")).toBe("unknown")
  })
})
