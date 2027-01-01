import { afterEach, describe, expect, it } from "vitest"
import type {
  GateAccessLine,
  GateAccessRules,
  GateAssistantLookFacts,
} from "@eido/schemas"
import { setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { askLocal } from "./answers"
import { look } from "./look"
import { contextOf, workOf } from "./rules.test-support"

// What core says of who is on an item, as the gate decides on it again (ADR 0023): only whoever
// core vouches for opens, and an attachment gets no more than its mail.

type Fact = GateAssistantLookFacts["items"][number]

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

const line = (thing: string, see: number): GateAccessLine => ({
  party: "claude",
  thing,
  see,
  hide: [],
})
const rules = (area: number, thing: string, see: number) => ({
  groups: [
    {
      id: "ada",
      kind: "person" as const,
      name: "Ada",
      match: ["ada@example.com"],
      about: "",
      areas: [],
    },
  ],
  lines: [line("area:email", area), line(thing, see)],
})

function gate(drawn: Partial<GateAccessRules>, over: Partial<Fact>) {
  current?.cleanup()
  const s = setup()
  current = s
  signedAccess(s.db, drawn)
  const fact: Fact = {
    id: "m1",
    version: "v1",
    addresses: ["eve@example.org"],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    length: 20,
    ...over,
  }
  const work = workOf((job) => {
    if (job.kind === "look")
      return Promise.resolve({ items: [fact], more: false })
    if (job.kind === "look_texts")
      return Promise.resolve({
        items: [{ id: fact.id, about: "Plot", text: "Every word of it" }],
      })
    const { id, addresses, matches, sensitive, others, partOf } = fact
    const source = {
      id,
      addresses,
      matches,
      sensitive,
      ...(others === undefined ? {} : { others }),
      ...(partOf === undefined ? {} : { partOf }),
    }
    return Promise.resolve({
      status: "answered",
      answer: "It is booked.",
      used: [{ area: "email", ...source }],
    })
  })
  return contextOf(s, { work })
}

/** Whether the text of the item is listed, and whether an answer that drew on it is passed on. */
async function given(drawn: Partial<GateAccessRules>, over: Partial<Fact>) {
  const listed = await look({ area: "email" }, gate(drawn, over))
  const answer = await askLocal({ question: "Is it?" }, gate(drawn, over))
  return [
    JSON.stringify(listed).includes("Every word of it"),
    answer.outcome === "ok",
  ]
}

describe("invariant: someone core does not vouch for", () => {
  const copied = { others: ["ada@example.com"] }

  it("opens nothing", async () => {
    const open = rules(5, "group:ada", 100)
    expect(await given(open, { addresses: ["ada@example.com"] })).toEqual([
      true,
      true,
    ])
    expect(await given(open, copied)).toEqual([false, false])
  })

  it("still closes", async () => {
    const close = rules(100, "group:ada", 0)
    expect(await given(close, {})).toEqual([true, true])
    expect(await given(close, copied)).toEqual([false, false])
  })
})

it("invariant: an attachment gets no more than its mail", async () => {
  const part = { id: "a1", partOf: "m1" }
  expect(await given(rules(100, "item:email:m1", 0), part)).toEqual([
    false,
    false,
  ])
  expect(await given(rules(5, "item:email:a1", 100), part)).toEqual([
    false,
    false,
  ])
  expect(await given(rules(100, "item:email:m1", 100), part)).toEqual([
    true,
    true,
  ])
})
