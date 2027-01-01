import { describe, expect, test } from "vitest"
import { chatAddress } from "../lib/old-addresses"
import {
  canOpen,
  findThings,
  openedThing,
  thingAskedFor,
  thingHref,
  thingKey,
  thingOf,
  THINGS,
} from "../lib/things"

describe("a thing's address", () => {
  test("carries its parameters and reads back as the same thing", () => {
    const href = thingHref(
      "bills",
      { status: "overdue", entity: "a&b" },
      { full: true }
    )
    expect(href).toBe("/?open=bills&status=overdue&entity=a%26b&full=1")
    expect(openedThing(href.slice(1))).toEqual({
      kind: "bills",
      params: { entity: "a&b", status: "overdue" },
      full: true,
    })
  })

  test("a parameter the thing does not take is dropped", () => {
    expect(openedThing("?open=day&intent=x&entity=7")?.params).toEqual({
      entity: "7",
    })
  })

  test.each([".", ".."])(
    "%j is no value: put in the path of a request it would name another one",
    (value) =>
      expect(
        openedThing(`?open=done&intent=${encodeURIComponent(value)}`)?.params
      ).toEqual({})
  )

  test.each(["", "?open=", "?open=toString", "?thread=x"])(
    "%j opens nothing",
    (search) => expect(openedThing(search)).toBeNull()
  )
})

test("the password manager goes by one name, also from its old address", () => {
  expect(thingOf("pass").title).toBe("Password manager")
  expect(
    chatAddress(new URL("https://eido.example.invalid/settings/pass"))
  ).toBe("/?open=pass")
})

test("each document is its own card; every other kind has one", () => {
  expect(thingKey("document", { id: "a" })).not.toBe(
    thingKey("document", { id: "b" })
  )
  expect(thingKey("document", { id: "a", page: "2" })).toBe(
    thingKey("document", { id: "a" })
  )
  expect(thingKey("bills", { status: "overdue" })).toBe(thingKey("bills", {}))
})

describe("thingAskedFor", () => {
  test.each([
    ["What's today?", "day"],
    ["my day", "day"],
    ["Who gets what", "access"],
    ["SHOW MY BILLS!", "bills"],
    ["what have you done, eido", "done"],
    ["Clear my inbox", "inbox"],
    ["clean up my inbox, please", "inbox"],
    ["Inbox zero!", "inbox"],
    ["catch up", "inbox"],
  ])("%s asks for %s", (message, kind) =>
    expect(thingAskedFor(message)).toBe(kind)
  )

  test.each([
    "what's waiting at the dentist",
    "add bills to my list",
    "clear my inbox of everything from the marina",
    "document",
    "",
  ])("%j is a question", (message) => expect(thingAskedFor(message)).toBeNull())

  test("what the owner calls their own opens for every thing, only not for eido itself", () => {
    const without = THINGS.flatMap((thing) =>
      "group" in thing &&
      !thing.phrases.some((phrase) => phrase.startsWith("my "))
        ? [thing.kind]
        : []
    )
    expect(without).toEqual(["health", "dev"])
  })

  test.each([
    ["my connections", "connections"],
    ["My replies?", "replies"],
    ["my money", "money"],
    ["my password manager", "pass"],
    ["Password manager", "pass"],
    ["Memories", "memories"],
    ["what do you know about me?", "memories"],
    ["Hidden names", "names"],
    ["Who is hidden?", "names"],
    ["stand-ins", "names"],
  ])("%s opens %s", (message, kind) =>
    expect(thingAskedFor(message)).toBe(kind)
  )

  test("no phrase names two things", () => {
    for (const thing of THINGS)
      if ("phrases" in thing)
        for (const phrase of thing.phrases)
          expect(thingAskedFor(phrase), phrase).toBe(thing.kind)
  })
})

describe("the Everything list", () => {
  const kinds = (query: string, devPanel = false) =>
    findThings(query, devPanel).flatMap(({ things }) =>
      things.map((thing) => thing.kind)
    )

  test("finds by title, by phrase and by other words, whatever their order", () => {
    expect(kinds("passkeys devices")).toEqual(["devices"])
    expect(kinds("queue")).toEqual(["waiting"])
    expect(kinds("spending")).toEqual(["money"])
    expect(kinds("preferences")).toEqual(["memories"])
    expect(kinds("newsletters")).toEqual(["inbox"])
    expect(kinds("zzz")).toEqual([])
  })

  test("the developer panel is in it only where it is on", () => {
    expect(canOpen("dev", false)).toBe(false)
    expect(kinds("developer")).toEqual([])
    expect(kinds("developer", true)).toEqual(["dev"])
  })

  test("has every thing that has a group once, and none that opens from another", () => {
    const all = kinds("", true)
    expect(all).toEqual([...new Set(all)])
    expect(all).toHaveLength(THINGS.filter((thing) => "group" in thing).length)
    expect(all).not.toContain("document")
  })
})
