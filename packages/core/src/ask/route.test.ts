import { describe, expect, test } from "vitest"
import {
  ROUTE_SCHEMA,
  namesOwnerData,
  overrideRoute,
  parseRoute,
  routeContent,
} from "./route"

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
    expect(routeContent("2030-06-01", "hi")).toBe(
      "Today is 2030-06-01.\nMessage: hi"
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
