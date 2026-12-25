import { describe, expect, it } from "vitest"
import { canonicalize, hashCanonicalString } from "./canonical"
import { intactIntent } from "./stored-intent"
import { sample } from "./test-fixtures"

describe("intactIntent", () => {
  const intent = sample("email.send")
  const json = canonicalize(intent)

  it.each([
    ["the stored text", json, hashCanonicalString(json), intent],
    [
      "another valid intent under the old hash",
      canonicalize(sample("email.archive")),
      hashCanonicalString(json),
      undefined,
    ],
    [
      "a text that is no JSON",
      "not json",
      hashCanonicalString(json),
      undefined,
    ],
    [
      "one that is no JSON with its own hash",
      "not json",
      hashCanonicalString("not json"),
      undefined,
    ],
    ["JSON that is no intent", "{}", hashCanonicalString("{}"), undefined],
    ["nothing", null, null, undefined],
  ])("reads %s", (_, payload_json, payload_hash, expected) => {
    expect(intactIntent({ payload_json, payload_hash })).toEqual(expected)
  })
})
