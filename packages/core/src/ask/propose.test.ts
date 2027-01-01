import { describe, expect, test } from "vitest"
import type { CoreApiProposalResponse } from "@eido/schemas"
import type { ProposalOutcome } from "../api/proposal-route"
import { fakeModel } from "../memory/capture.test-support"
import { proposeAnswer, proposeTurn } from "./propose"

// The propose route's answer, written by code from the proposer's outcome (#1295).

type Stored = CoreApiProposalResponse["intents"][number]

function stored(intentId: string, kind: string): Stored {
  return {
    intentId,
    kind,
    tier: "approval",
    state: "pending",
    activityHref: `/?open=done&intent=${intentId}`,
  }
}

function body(
  status: CoreApiProposalResponse["status"],
  extra: Partial<CoreApiProposalResponse> = {}
): ProposalOutcome {
  return { limited: false, body: { status, intents: [], ...extra } }
}

describe("proposeAnswer", () => {
  test("one stored intent is named by its kind", () => {
    expect(
      proposeAnswer(
        body("proposed", { intents: [stored("i1", "things.cancel_todo")] })
      )
    ).toEqual({
      status: "answered",
      answer: "Proposed 1 change for your approval: things.cancel_todo.",
    })
  })

  test("a part that did not pass is said beside the one that did", () => {
    expect(
      proposeAnswer(
        body("rejected", {
          intents: [stored("i1", "things.add_todo")],
          reason: "part_failed",
        })
      ).answer
    ).toBe(
      "Proposed 1 change for your approval: things.add_todo. The rest was not proposed."
    )
  })

  test("several intents are counted, and each kind is named once", () => {
    expect(
      proposeAnswer(
        body("proposed", {
          intents: [
            stored("i1", "things.create_todo"),
            stored("i2", "calendar.event_create"),
            stored("i3", "things.create_todo"),
          ],
        })
      )
    ).toEqual({
      status: "answered",
      answer:
        "Proposed 3 changes for your approval: things.create_todo, calendar.event_create.",
    })
  })

  test("what was proposed is said with the app that could not be reached", () => {
    expect(
      proposeAnswer(
        body("proposed", {
          intents: [stored("i1", "things.create_todo")],
          reason: "calendar_unread",
        })
      ).answer
    ).toBe(
      "Proposed 1 change for your approval: things.create_todo. eido couldn't reach Calendar, so that part was not proposed."
    )
  })

  test.each([
    "rejected",
    "needs_connector",
    "needs_choice",
    "refused",
  ] as const)(
    "what was proposed before the rest came to nothing is said: %s",
    (status) => {
      expect(
        proposeAnswer(
          body(status, { intents: [stored("i1", "things.create_todo")] })
        )
      ).toEqual({
        status: "answered",
        answer:
          "Proposed 1 change for your approval: things.create_todo. The rest was not proposed.",
      })
    }
  )

  test.each([
    ["empty", "Nothing to propose from that."],
    ["rejected", "Nothing was proposed: the proposal did not pass its checks."],
    [
      "needs_connector",
      "Nothing was proposed: more than one mail connector could send it.",
    ],
    [
      "needs_choice",
      "Nothing was proposed: more than one calendar or list could hold it.",
    ],
  ] as const)("%s is answered in words", (status, answer) => {
    expect(proposeAnswer(body(status))).toEqual({ status: "answered", answer })
  })

  test("the hourly limit refuses the turn", () => {
    expect(proposeAnswer({ limited: true })).toEqual({
      status: "refused",
      answer: "",
      reason: "the hourly proposal limit is reached",
    })
  })

  test("an unknown mail connector refuses the turn", () => {
    expect(proposeAnswer({ limited: false, unknownConnector: true })).toEqual({
      status: "refused",
      answer: "",
      reason: "the mail connector is unknown",
    })
  })

  test("a refused proposal carries core's reason code", () => {
    expect(proposeAnswer(body("refused", { reason: "invalid_reply" }))).toEqual(
      { status: "refused", answer: "", reason: "invalid_reply" }
    )
  })

  test("a refused proposal with no reason says why in words", () => {
    expect(proposeAnswer(body("refused")).reason).toBe(
      "no usable proposal from the model"
    )
  })
})

describe("proposeTurn", () => {
  const { queue } = fakeModel({})

  test("hands the proposer the question alone and reads nothing", async () => {
    const texts: string[] = []
    const result = await proposeTurn(
      "Cancel the dentist to-do",
      (text) => {
        texts.push(text)
        return Promise.resolve(
          body("proposed", { intents: [stored("i1", "things.cancel_todo")] })
        )
      },
      { queue }
    )
    expect(texts).toEqual(["Cancel the dentist to-do"])
    expect(result).toEqual({
      status: "answered",
      answer: "Proposed 1 change for your approval: things.cancel_todo.",
      citations: [],
      coverage: {
        searched: 0,
        matched: 0,
        readInFull: 0,
        readPartially: 0,
        notRead: 0,
        label: "nothing searched",
      },
      facts: { matchCount: null },
      figures: [],
      followUps: [],
      droppedTags: [],
      possiblyTruncated: false,
      route: "propose",
      proposalResult: {
        status: "proposed",
        intents: [stored("i1", "things.cancel_todo")],
      },
    })
  })

  test("a choice core needs comes with its options", async () => {
    const connectors = [
      { connector: "gmail", label: "casey@example.invalid" },
      { connector: "proton-mail", label: "casey@proton.example.invalid" },
    ]
    const result = await proposeTurn(
      "Email Sam",
      () => Promise.resolve(body("needs_connector", { connectors })),
      { queue }
    )
    expect(result.proposalResult).toEqual({
      status: "needs_connector",
      intents: [],
      connectors,
    })
  })

  test("a refused outcome carries its reason on the result", async () => {
    const result = await proposeTurn(
      "Cancel it",
      () => Promise.resolve({ limited: true }),
      { queue }
    )
    expect(result.status).toBe("refused")
    expect(result.reason).toBe("the hourly proposal limit is reached")
    expect(result).not.toHaveProperty("proposalResult")
  })
})
