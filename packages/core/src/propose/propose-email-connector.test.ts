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

const choice = (answer: string): string => JSON.stringify({ choice: answer })

const sent = (current: Harness): unknown[] =>
  current.gate.proposals.map((proposal) => proposal.intent)

describe("an email proposed from free text", () => {
  test("goes to the only mail connector without asking the model or the owner", async () => {
    const { h, request } = await setup([GMAIL], [reply([DRAFT])])
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "gmail" }])
    expect(h.completions()).toHaveLength(1)
  })

  test("with two mail connectors goes to the one the owner picked, over the one the model named, without asking the model", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([{ ...DRAFT, connector: "gmail" }])]
    )
    await proposeIntents({ ...request, emailConnector: "proton-mail" }, h.deps)
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "proton-mail" }])
    expect(h.completions()).toHaveLength(1)
  })

  test("asks the owner again when their pick is not one of the connectors", async () => {
    const { h, request } = await setup([GMAIL, PROTON], [reply([DRAFT])])
    const result = await proposeIntents(
      { ...request, emailConnector: "outlook" },
      h.deps
    )
    expect(result).toMatchObject({
      status: "needs_connector",
      connectors: [GMAIL, PROTON],
    })
    expect(h.gate.proposals).toHaveLength(0)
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
    expect(h.completions()).toHaveLength(1)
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
    expect(h.completions()).toHaveLength(1)
  })
})

describe("with two mail connectors and no pick, the local model's choice", () => {
  test("is kept when it names one of the connectors, and nobody is asked", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([DRAFT]), choice("2")]
    )
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "proton-mail" }])
  })

  test("is asked with the owner's words, the email's recipient and each account", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([DRAFT]), choice("1")]
    )
    await proposeIntents(request, h.deps)
    const asked = lastContent(h, 1)
    expect(asked).toContain("Email Cleo about the digest")
    expect(asked).toContain("cleo.varn@example.invalid")
    expect(asked).toContain("1. casey@example.invalid")
    expect(asked).toContain("2. casey@proton.example.invalid")
  })

  test("is rejected when it names no connector of the set, and the owner is asked", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([DRAFT]), choice("3")]
    )
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({
      status: "needs_connector",
      connectors: [GMAIL, PROTON],
      intents: [],
    })
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("asks the owner when the model is unsure, and sends nothing to the gate", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([DRAFT]), choice("unsure")]
    )
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({
      status: "needs_connector",
      connectors: [GMAIL, PROTON],
    })
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("replaces a connector the proposal named, even one that is not enabled", async () => {
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([{ ...DRAFT, connector: "outlook" }]), choice("1")]
    )
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([{ ...DRAFT, connector: "gmail" }])
  })

  test("is asked once and pins every email of the reply", async () => {
    const second = { ...DRAFT, args: { ...DRAFT.args, subject: "Lorem" } }
    const { h, request } = await setup(
      [GMAIL, PROTON],
      [reply([DRAFT, second, ARCHIVE]), choice("2")]
    )
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([
      { ...DRAFT, connector: "proton-mail" },
      { ...second, connector: "proton-mail" },
      ARCHIVE,
    ])
    expect(h.completions()).toHaveLength(2)
  })
})

describe("a request with no email in it", () => {
  test("is not asked which mail connector, even with two enabled", async () => {
    const { h, request } = await setup([GMAIL, PROTON], [reply([ARCHIVE])])
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([ARCHIVE])
    expect(h.completions()).toHaveLength(1)
  })
})
