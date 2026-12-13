import type { CoreApiProposalResponse } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import {
  rejectionSeed,
  SEED_REQUEST_MAX,
  setAskSeed,
  takeAskSeed,
} from "../lib/ask-seed"
import {
  ambiguousReply,
  emptyReply,
  needsCalendarReply,
  needsConnectorReply,
  proposedOne,
  proposedTwo,
  refusedReply,
  rejectedReply,
} from "./fixtures/proposals"

const refusedIntent = (
  kind: string,
  reason: string | undefined,
  id = kind
): CoreApiProposalResponse["intents"][number] => ({
  intentId: `intent-${id}`,
  kind,
  tier: "approval",
  state: "rejected",
  activityHref: `/activity?intent=intent-${id}`,
  ...(reason === undefined ? {} : { reason }),
})

describe("rejectionSeed", () => {
  test("names the request, each refused intent's kind and the gate's reason, and nothing else", () => {
    expect(
      rejectionSeed("Email Sam the notes from Tuesday", ambiguousReply)
    ).toEqual({
      question:
        'Eido couldn\'t make this request: "Email Sam the notes from Tuesday". The gate refused email.send (ambiguous_operation). Which connector or setting is behind that, and how do I change it?',
      request: "Email Sam the notes from Tuesday",
    })
  })

  test("lists every distinct refusal once, in the order the gate gave them", () => {
    const seed = rejectionSeed("Send both", {
      status: "proposed",
      intents: [
        refusedIntent("email.send", "connector_disabled", "a"),
        refusedIntent("email.send", "connector_disabled", "b"),
        refusedIntent("file.move", "path_not_allowed"),
      ],
    })
    expect(seed?.question).toContain(
      "The gate refused email.send (connector_disabled), file.move (path_not_allowed)."
    )
  })

  test("keeps the question inside what Ask accepts when the request and the refusals are long", () => {
    const intents = Array.from({ length: 50 }, (_, index) =>
      refusedIntent(`kind.${String(index)}`.padEnd(64, "k"), "r".repeat(100))
    )
    const seed = rejectionSeed("x".repeat(2000), {
      status: "proposed",
      intents,
    })
    expect(seed?.question.length).toBeLessThanOrEqual(2000)
    expect(seed?.question).toContain(`${"x".repeat(SEED_REQUEST_MAX - 1)}…`)
    expect(seed?.question).not.toContain("x".repeat(SEED_REQUEST_MAX))
    expect(seed?.question).not.toContain("kind.5")
  })

  test("puts a multi-line request on one line", () => {
    expect(
      rejectionSeed("Email Sam\n\n  the notes", ambiguousReply)?.question
    ).toContain('"Email Sam the notes"')
  })

  test.each([
    ["a proposal the gate stored", proposedOne],
    [
      "a proposal where one intent was stored and one refused",
      {
        status: "proposed",
        intents: [...ambiguousReply.intents, ...proposedOne.intents],
      },
    ],
    [
      "a refusal that carries no reason",
      {
        status: "proposed",
        intents: [refusedIntent("email.send", undefined)],
      },
    ],
    ["a proposal with no intent", { status: "proposed", intents: [] }],
    ["a reply the model failed twice", rejectedReply],
    ["a refused request", refusedReply],
    ["an empty reply", emptyReply],
    ["a mail connector question", needsConnectorReply],
    ["an Apple calendar question", needsCalendarReply],
    ["two stored actions", proposedTwo],
  ] satisfies [string, CoreApiProposalResponse][])(
    "sends nothing to Ask for %s",
    (_name, response) => {
      expect(rejectionSeed("Email Sam", response)).toBeUndefined()
    }
  )
})

describe("the Ask seed hand-off", () => {
  test("hands the seed over once and then nothing", () => {
    setAskSeed({ question: "Why?", request: "Email Sam" })
    expect(takeAskSeed()).toEqual({ question: "Why?", request: "Email Sam" })
    expect(takeAskSeed()).toBeUndefined()
  })
})
