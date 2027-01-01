import { describe, expect, test } from "vitest"
import type { Turn } from "../conversation/types"
import { estimateTokens } from "../inference/budget"
import { ESTIMATE_BOUNDARY, plainContent } from "../inference/fence"
import {
  ROUTE_SCHEMA,
  ROUTE_SYSTEM,
  namesOwnerData,
  overrideRoute,
  parseRoute,
  routeContent,
  routeRequestContent,
} from "./route"

const TODAY = "Today is Saturday, 2030-06-01."

describe("parseRoute", () => {
  test("a search route carries its plan, with terms trimmed", () => {
    expect(
      parseRoute(
        '{"route":"search","terms":[" invoice "],"after":"2030-01-01","wants":"count"}'
      )
    ).toEqual({
      route: "search",
      plan: { terms: ["invoice"], after: "2030-01-01", wants: "count" },
    })
  })

  test("a read route names its area", () => {
    expect(parseRoute('{"route":"read","area":"calendar"}')).toEqual({
      route: "read",
      area: "calendar",
    })
  })

  test("a propose route", () => {
    expect(parseRoute('{"route":"propose"}')).toEqual({ route: "propose" })
  })

  test("a chat route names its topic", () => {
    expect(parseRoute('{"route":"chat","topic":"greeting"}')).toEqual({
      route: "chat",
      topic: "greeting",
    })
  })

  test.each([
    ["not JSON", "search"],
    ["not an object", '["chat"]'],
    ["null", "null"],
    ["no route", '{"topic":"greeting"}'],
    ["an unknown route", '{"route":"delete"}'],
    ["a search with no terms", '{"route":"search","wants":"find"}'],
    [
      "a search with a malformed date",
      '{"route":"search","terms":["x"],"after":"last week","wants":"find"}',
    ],
    ["a read of an unknown area", '{"route":"read","area":"bank"}'],
    ["a chat with no topic", '{"route":"chat"}'],
    ["a chat with an unknown topic", '{"route":"chat","topic":"weather"}'],
  ])("%s is not a route", (_name, text) => {
    expect(parseRoute(text)).toBeNull()
  })
})

describe("ROUTE_SCHEMA", () => {
  test("the search branch takes exactly the plan's fields beside the route", () => {
    const search = ROUTE_SCHEMA.oneOf[0]
    expect(Object.keys(search.properties)).toEqual([
      "route",
      "terms",
      "after",
      "before",
      "wants",
    ])
    expect(search.required).toEqual(["route", "terms", "wants"])
  })
})

describe("routeContent", () => {
  test("gives the date the plan's relative dates resolve against", () => {
    expect(routeContent(TODAY, "hi")).toBe(
      "Today is Saturday, 2030-06-01.\nMessage: hi"
    )
  })
})

describe("namesOwnerData", () => {
  test.each([
    ["a data area", "thanks, anything new in my inbox?"],
    ["a calendar word", "great, and my next meeting?"],
    ["a person", "hi, did Priya Okafor write back?"],
    ["a person in a second sentence", "Thanks! What about Marta?"],
    ["an email address", "hello ines@example.invalid"],
    ["a handle", "hey @jun"],
    ["a weekday", "hello, what about friday"],
    ["a relative day", "thanks, and yesterday?"],
    ["a relative week", "hi, how was last week"],
    ["a short month with a day", "hey, what about May 3"],
    ["a day before a month", "hey, and 3rd jan?"],
    ["an ISO date", "what about 2030-01-05"],
    ["a slash date", "and 1/5?"],
    ["a year", "hi, how was 2029"],
    ["a time ago", "hello, 3 weeks ago"],
  ])("%s counts", (_name, message) => {
    expect(namesOwnerData(message)).toBe(true)
  })

  test.each([
    ["a greeting", "hi"],
    ["thanks", "Thanks, that helps!"],
    ["a capability question", "What can you do?"],
    ["a capital first word only", "Hello there"],
    ["the pronoun I", "hi, I just wanted to say hello"],
    ["a contraction of I", "ok I'm back"],
    ["the assistant's name", "hello Eido"],
    ["may as a verb", "may I ask how you work?"],
  ])("%s does not count", (_name, message) => {
    expect(namesOwnerData(message)).toBe(false)
  })
})

describe("overrideRoute", () => {
  test("a chat route that names the owner's data becomes a search with no plan", () => {
    expect(
      overrideRoute(
        { route: "chat", topic: "greeting" },
        "hi, did Priya write back?"
      )
    ).toEqual({ route: "search", plan: null })
  })

  test("a plain chat route stands", () => {
    expect(
      overrideRoute({ route: "chat", topic: "thanks" }, "thanks!")
    ).toEqual({ route: "chat", topic: "thanks" })
  })

  test("a non-chat route stands whatever the message names", () => {
    expect(
      overrideRoute({ route: "propose" }, "email Priya on friday")
    ).toEqual({ route: "propose" })
  })
})

describe("routeRequestContent", () => {
  const MESSAGE = "what about last week?"
  const CHARS = 3
  const userTurn = (n: number, text: string): Turn => ({
    id: `t${String(n)}`,
    role: "user",
    text,
    at: `2030-05-${String(10 + n)}T09:00:00Z`,
    sources: [],
  })
  /** A user turn of about 2000 estimated tokens that starts with its own marker. */
  const bigTurn = (n: number): Turn =>
    userTurn(n, `TURN${String(n)}-${"x".repeat(5990)}`)
  const render = (content: ReturnType<typeof routeRequestContent>): string =>
    typeof content === "string"
      ? content
      : plainContent(content ?? [], ESTIMATE_BOUNDARY)
  const fixedTokens =
    estimateTokens(ROUTE_SYSTEM, CHARS) +
    estimateTokens(JSON.stringify(ROUTE_SCHEMA), CHARS) +
    estimateTokens(routeContent(TODAY, MESSAGE), CHARS)

  test("no history is the plain message content", () => {
    expect(
      routeRequestContent(TODAY, MESSAGE, undefined, 40_000, CHARS, "Etc/UTC")
    ).toBe("Today is Saturday, 2030-06-01.\nMessage: what about last week?")
  })

  test("history with no turns and no digest is the plain message content too", () => {
    expect(
      routeRequestContent(
        TODAY,
        MESSAGE,
        { turns: [] },
        40_000,
        CHARS,
        "Etc/UTC"
      )
    ).toBe("Today is Saturday, 2030-06-01.\nMessage: what about last week?")
  })

  test("prior turns, the digest and the message are laid out in order, model text fenced", () => {
    const content = routeRequestContent(
      TODAY,
      MESSAGE,
      {
        turns: [
          userTurn(1, "any invoices?"),
          {
            id: "t2",
            role: "assistant",
            text: "Two found.",
            at: "2030-05-12T09:00:00Z",
            sources: [],
            route: "search",
          },
        ],
        digest: "Earlier: talked about invoices.",
      },
      40_000,
      CHARS,
      "Etc/UTC"
    )
    expect(render(content)).toBe(
      [
        "Earlier in this conversation (summary):",
        '<material id="00000000000000000000000000000000" source="summary">',
        "Earlier: talked about invoices.",
        '</material id="00000000000000000000000000000000">',
        "",
        "Conversation so far:",
        "[user Sat, May 11, 2030, 9:00 AM] any invoices?",
        "[assistant Sun, May 12, 2030, 9:00 AM route=search]",
        '<material id="00000000000000000000000000000000" source="assistant">',
        "Two found.",
        '</material id="00000000000000000000000000000000">',
        "",
        TODAY,
        "Message: what about last week?",
      ].join("\n")
    )
  })

  test("an assistant turn from before routes carries no route label", () => {
    const content = routeRequestContent(
      TODAY,
      MESSAGE,
      {
        turns: [
          {
            id: "t2",
            role: "assistant",
            text: "Old reply.",
            at: "2030-05-12T09:00:00Z",
            sources: [],
          },
        ],
      },
      40_000,
      CHARS,
      "Etc/UTC"
    )
    expect(render(content)).toContain(
      "[assistant Sun, May 12, 2030, 9:00 AM]\n"
    )
  })

  test("the raw window is a quarter of the budget: the newest turns stay, the oldest are dropped", () => {
    // Four turns of about 2000 tokens fit in a quarter (10 000 tokens); a fifth would not.
    const turns = [1, 2, 3, 4, 5, 6].map(bigTurn)
    const text = render(
      routeRequestContent(TODAY, MESSAGE, { turns }, 40_000, CHARS, "Etc/UTC")
    )
    expect(
      [1, 2, 3, 4, 5, 6].filter((n) => text.includes(`TURN${String(n)}-`))
    ).toEqual([3, 4, 5, 6])
  })

  test("a digest larger than a quarter of the budget is left out; the raw turns stay", () => {
    const text = render(
      routeRequestContent(
        TODAY,
        MESSAGE,
        { turns: [bigTurn(1)], digest: `DIGEST-${"y".repeat(31_000)}` },
        40_000,
        CHARS,
        "Etc/UTC"
      )
    )
    expect(text).not.toContain("DIGEST-")
    expect(text).toContain("TURN1-")
  })

  test("a digest that fits is kept beside a full raw window", () => {
    const text = render(
      routeRequestContent(
        TODAY,
        MESSAGE,
        {
          turns: [1, 2, 3, 4].map(bigTurn),
          digest: `DIGEST-${"y".repeat(2000)}`,
        },
        40_000,
        CHARS,
        "Etc/UTC"
      )
    )
    expect(text).toContain("DIGEST-")
    expect(text).toContain("TURN1-")
  })

  test("history never crowds out the message: with no room past the fixed part it is the plain content", () => {
    expect(
      routeRequestContent(
        TODAY,
        MESSAGE,
        { turns: [userTurn(1, "any invoices?")], digest: "A digest." },
        fixedTokens + 3,
        CHARS,
        "Etc/UTC"
      )
    ).toBe("Today is Saturday, 2030-06-01.\nMessage: what about last week?")
  })

  test("a message that does not fit the budget returns null, with or without history", () => {
    expect(
      routeRequestContent(
        TODAY,
        MESSAGE,
        { turns: [userTurn(1, "any invoices?")] },
        fixedTokens - 1,
        CHARS,
        "Etc/UTC"
      )
    ).toBeNull()
    expect(
      routeRequestContent(
        TODAY,
        MESSAGE,
        undefined,
        fixedTokens - 1,
        CHARS,
        "Etc/UTC"
      )
    ).toBeNull()
  })
})
