import { afterEach, describe, expect, test, vi } from "vitest"
import { ACCESS_AREAS, LEAST_TO_ASK, type GateAccessLine } from "@eido/schemas"
import {
  APPLE_WAIT_MS,
  endedWords,
  loadOutside,
  outsideModels,
  readsWords,
} from "../lib/admin/outside-models"
import { accessRules, accessView } from "./fixtures/access"
import { fakeGate, json } from "./fixtures/admin-connectors"
import {
  capabilities,
  mailSummaries,
  planning,
  withProvider,
} from "./fixtures/inference"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const line = (party: string, thing: string, see = 45): GateAccessLine => ({
  party,
  thing,
  see,
  hide: ["numbers"],
})
const rulesWith = (lines: GateAccessLine[] = [], dial = 3, edition = 2) =>
  accessRules({ lines, dial, edition })

describe("what the rules let a model read, in words", () => {
  test.each([
    ["no line at all", [], undefined],
    ["a line that closes", [line("openai", "area:email", 0)], undefined],
    ["someone else's line", [line("claude", "area:email")], undefined],
    ["one area", [line("openai", "area:docs")], "Documents"],
    [
      "only a count, which no model is asked with",
      [line("openai", "area:docs", LEAST_TO_ASK - 1)],
      undefined,
    ],
    [
      "a count in one area, and who and when in another",
      [
        line("openai", "area:docs", LEAST_TO_ASK - 1),
        line("openai", "area:email", LEAST_TO_ASK),
      ],
      "Email",
    ],
    [
      "a count in an area, and more about one topic in it",
      [
        line("openai", "area:docs", 5),
        line("openai", "area:email", 5),
        line("openai", "group:garden"),
      ],
      "Parts of email and documents",
    ],
    [
      "two areas",
      [line("openai", "area:docs"), line("openai", "area:email")],
      "Email and documents",
    ],
    [
      "one topic, in the areas it is looked for in",
      [line("openai", "group:garden")],
      "Parts of email and documents",
    ],
    [
      "an area, and one person in another",
      [line("openai", "area:email"), line("openai", "group:texts/rowan-hale")],
      "Email, and parts of texts",
    ],
    [
      "all of them",
      ACCESS_AREAS.map((area) => line("openai", `area:${area}`)),
      "All seven areas",
    ],
  ] as const)("%s", (_, lines, words) => {
    expect(readsWords(rulesWith([...lines]), "openai")).toBe(words)
  })
})

describe("one row for each", () => {
  const rows = (
    lines: GateAccessLine[] = [],
    {
      held = capabilities,
      verified = true,
      dial = 3,
      apple = true,
    }: {
      held?: typeof capabilities
      verified?: boolean
      dial?: number
      apple?: boolean | null
    } = {}
  ) =>
    Object.fromEntries(
      outsideModels({
        capabilities: held,
        access: { rules: rulesWith(lines, dial), verified },
        apple: apple ?? undefined,
      }).map(({ party, state, says }) => [party, `${state}: ${says}`])
    )

  test("what is missing comes before what the rules say", () => {
    expect(rows()).toEqual({
      anthropic: "closed: No rule lets it read anything",
      openai: "closed: No model chosen",
      gemini: "closed: No key",
      lumo: "closed: No key",
      apple: "closed: No rule lets it read anything",
    })
  })

  test("a rule opens something: it can be asked, or waits for a key or a model", () => {
    expect(
      rows(
        ["anthropic", "openai", "gemini", "apple"].map((party) =>
          line(party, "area:email")
        )
      )
    ).toMatchObject({
      anthropic: "asks: Email",
      openai: "waits: No model chosen, so eido can’t ask it",
      gemini: "waits: No key, so eido can’t ask it",
      apple: "asks: Email",
    })
  })

  test("a count is said to be too little, and never as asking", () => {
    expect(
      rows([line("anthropic", "area:email", 5), line("apple", "area:email", 5)])
    ).toMatchObject({
      anthropic: "closed: Only a count, so eido doesn’t ask it",
      apple: "closed: Only a count, so eido doesn’t ask it",
    })
  })

  test("Apple's model is said to be asked only once Eido Helper is set up for it", () => {
    const open = [line("apple", "area:email")]
    expect(rows(open, { apple: false }).apple).toBe(
      "waits: Eido Helper isn’t set up for Apple’s model yet"
    )
    expect(rows(open, { apple: null }).apple).toBe(
      "waits: Could not check whether Eido Helper is set up for it"
    )
    expect(rows(open).apple).toBe("asks: Email")
    // With no rule there is nothing to set it up for.
    expect(rows([], { apple: false }).apple).toBe(
      "closed: No rule lets it read anything"
    )
  })

  test("the dial at its widest opens Apple's model and no other", () => {
    expect(rows([], { dial: 5 })).toMatchObject({
      // Every area but memories, which no setting of the dial opens.
      apple:
        "asks: Email, texts, money, documents, the calendar and to-dos, from the main dial",
      anthropic: "closed: No rule lets it read anything",
    })
  })

  test("invariant: with rules that could not be checked, nothing is said to be readable", () => {
    const held = withProvider("gemini", { key: true, model: "example-2" })
    const said = rows([line("anthropic", "area:email")], {
      held,
      verified: false,
      dial: 5,
    })
    expect(said).toMatchObject({
      anthropic: "closed: Nothing until you sign your rules again",
      gemini: "closed: Nothing until you sign your rules again",
      apple: "closed: Nothing until you sign your rules again",
    })
  })
})

test("an old route says what it sent, and where", () => {
  expect(endedWords(planning)).toBe(
    "“Planning” sent questions to OpenAI and Anthropic."
  )
  expect(endedWords(mailSummaries)).toBe(
    "“Mail summaries” sent Proton mail to Proton Lumo to be summed up."
  )
  expect(endedWords({ ...planning, to: [] })).toBe(
    "“Planning” sent questions to another model."
  )
})

describe("reading both together", () => {
  test.each([
    ["both", 200, 200, "ready"],
    ["the session ended", 200, 401, "expired"],
    ["one failed", 500, 200, "error"],
    ["the other failed", 200, 500, "error"],
  ])("%s", async (_, held, access, status) => {
    vi.stubGlobal(
      "fetch",
      fakeGate({
        "GET /inference/capabilities": () => json(held, capabilities),
        "GET /access": () => json(access, accessView()),
      }).fetch
    )
    expect((await loadOutside()).status).toBe(status)
  })

  test.each([
    ["core says it is", () => json(200, { apple: true }), true],
    ["core says it is not", () => json(200, { apple: false }), false],
    ["core does not say", () => json(404, {}), undefined],
    ["core says something else", () => json(200, { apple: "yes" }), undefined],
    [
      "core does not answer",
      () => Promise.reject(new TypeError("network")),
      undefined,
    ],
  ])(
    "whether Apple's model can be asked, and the list all the same, when %s",
    async (_, readers, apple) => {
      vi.stubGlobal(
        "fetch",
        fakeGate({
          "GET /inference/capabilities": () => json(200, capabilities),
          "GET /access": () => json(200, accessView()),
          "GET /api/core/ask/readers": readers,
        }).fetch
      )
      expect(await loadOutside()).toMatchObject({
        status: "ready",
        data: { apple },
      })
    }
  )

  test("a core that never answers does not hold up the list", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    vi.stubGlobal(
      "fetch",
      fakeGate({
        "GET /inference/capabilities": () => json(200, capabilities),
        "GET /access": () => json(200, accessView()),
        "GET /api/core/ask/readers": () => new Promise<Response>(() => {}),
      }).fetch
    )
    const loading = loadOutside()
    await vi.advanceTimersByTimeAsync(APPLE_WAIT_MS)
    expect(await loading).toMatchObject({
      status: "ready",
      data: { apple: undefined },
    })
  })

  test("the Mac does not answer", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
    expect((await loadOutside()).status).toBe("unreachable")
  })
})
