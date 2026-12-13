import { afterEach, describe, expect, test } from "vitest"
import { proposeIntents } from "./propose"
import type { ProposalRequest } from "./propose"
import type { EmailConnectorChoice } from "./email-connectors"
import { harness, seedNewsletters, type Harness } from "./propose.test-support"

const DRAFT = {
  kind: "email.draft",
  args: {
    to: ["cleo.varn@example.invalid"],
    subject: "Re: Weekly digest",
    body: "Lorem ipsum.",
    inReplyToMessageId: "nl-2",
  },
}
const ARCHIVE = {
  kind: "email.archive",
  args: { messageIds: ["nl-1", "nl-2"] },
}
const reply = (intents: unknown[]): string =>
  JSON.stringify({ result: "intents", intents })

const GMAIL: EmailConnectorChoice = {
  connector: "gmail",
  label: "casey@example.invalid",
}
const PROTON: EmailConnectorChoice = {
  connector: "proton-mail",
  label: "casey@proton.example.invalid",
}

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

async function setup(
  choices: readonly EmailConnectorChoice[] | undefined,
  replies: string[]
): Promise<{ h: Harness; request: ProposalRequest }> {
  h = await harness({ replies })
  const seed = seedNewsletters(h.db)
  if (choices !== undefined)
    h.deps.emailConnectors = () => Promise.resolve(choices)
  return {
    h,
    request: {
      id: "req-1",
      text: "Email Cleo about the digest",
      seed,
      kinds: ["email.draft", "email.archive"],
    },
  }
}

const lastContent = (current: Harness, call: number): string =>
  current.completions()[call]?.messages.at(-1)?.content ?? ""

const sent = (current: Harness): unknown[] =>
  current.gate.proposals.map((proposal) => proposal.intent)

describe("an email proposed from free text", () => {
  test("goes to the only mail connector without asking", async () => {
    const { h, request } = await setup([GMAIL], [reply([DRAFT])])
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "gmail" }])
  })

  test("with two mail connectors asks which, and sends nothing to the gate", async () => {
    const { h, request } = await setup([GMAIL, PROTON], [reply([DRAFT])])
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({
      status: "needs_connector",
      connectors: [GMAIL, PROTON],
      intents: [],
    })
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("with two mail connectors goes to the one the owner picked, over the one the model named", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([{ ...DRAFT, connector: "gmail" }])]
    )
    await proposeIntents({ ...request, emailConnector: "proton-mail" }, h.deps)
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "proton-mail" }])
  })

  test("the pick is pinned on the email only, not on another kind in the same reply", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([DRAFT, ARCHIVE])]
    )
    await proposeIntents({ ...request, emailConnector: "proton-mail" }, h.deps)
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "proton-mail" }, ARCHIVE])
  })

  test("with no mail connector known leaves the intent for the gate to decide", async () => {
    const { h, request } = await setup([], [reply([DRAFT])])
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([DRAFT])
  })

  test("without a source of mail connectors leaves the intent for the gate to decide", async () => {
    const { h, request } = await setup(undefined, [reply([DRAFT])])
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([DRAFT])
  })

  test("a connector given for the whole request wins over the pick and asks nothing", async () => {
    const { h, request } = await setup([GMAIL, PROTON], [reply([DRAFT])])
    await proposeIntents(
      { ...request, connector: "gmail", emailConnector: "proton-mail" },
      h.deps
    )
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "gmail" }])
  })
})

describe("a mail connector the model suggests", () => {
  test("is kept when it is one of two enabled, and nobody is asked", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([{ ...DRAFT, connector: "proton-mail" }])]
    )
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "proton-mail" }])
  })

  test("is refused when it names no enabled connector, and the retry is told which field", async () => {
    const outlook = { ...DRAFT, connector: "outlook" }
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([outlook]), reply([outlook])]
    )
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("rejected")
    expect(sent(h)).toEqual([])
    expect(lastContent(h, 1)).toContain(
      "unknown_connector at $.intents[0].connector"
    )
  })

  test("a refused name is corrected on the retry", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [
        reply([{ ...DRAFT, connector: "outlook" }]),
        reply([{ ...DRAFT, connector: "gmail" }]),
      ]
    )
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({ status: "proposed", retried: true })
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "gmail" }])
  })

  test("with a second email that names none, the owner is asked and nothing is sent", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([{ ...DRAFT, connector: "gmail" }, DRAFT])]
    )
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("needs_connector")
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("is overridden by a connector given for the whole request, even a name that is not enabled", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([{ ...DRAFT, connector: "outlook" }])]
    )
    await proposeIntents({ ...request, connector: "gmail" }, h.deps)
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "gmail" }])
  })

  test("is replaced by the only enabled connector", async () => {
    const { h, request } = await setup(
      [PROTON],
      [reply([{ ...DRAFT, connector: "gmail" }])]
    )
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "proton-mail" }])
  })
})

describe("what the model is told about mail connectors", () => {
  const listing = (current: Harness): string => lastContent(current, 0)

  test("two enabled connectors are listed with their accounts, and the model may leave the name out", async () => {
    const { h, request } = await setup([GMAIL, PROTON], [reply([DRAFT])])
    await proposeIntents(request, h.deps)
    expect(listing(h)).toContain("- gmail: casey@example.invalid")
    expect(listing(h)).toContain("- proton-mail: casey@proton.example.invalid")
    expect(listing(h)).toContain("leave connector out")
  })

  test.each([
    ["one enabled connector", [GMAIL], undefined],
    ["none known", [], undefined],
    ["the owner's pick", [GMAIL, PROTON], "gmail"],
  ])("is not told with %s", async (_name, choices, pick) => {
    const { h, request } = await setup(choices, [reply([DRAFT])])
    await proposeIntents(
      { ...request, ...(pick === undefined ? {} : { emailConnector: pick }) },
      h.deps
    )
    expect(listing(h)).not.toContain("Mail connectors the owner can send from")
  })

  test("is not told when no email kind is offered", async () => {
    const { h, request } = await setup([GMAIL, PROTON], [reply([ARCHIVE])])
    await proposeIntents({ ...request, kinds: ["email.archive"] }, h.deps)
    expect(listing(h)).not.toContain("Mail connectors the owner can send from")
  })
})

describe("a request with no email in it", () => {
  test("is not asked which mail connector, even with two enabled", async () => {
    const { h, request } = await setup([GMAIL, PROTON], [reply([ARCHIVE])])
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([ARCHIVE])
  })
})
