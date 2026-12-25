import type { AccessArea } from "@eido/schemas"
import { afterEach, expect, it } from "vitest"
import type { Policy } from "../policy"
import { setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { askLocal } from "./answers"
import { look } from "./look"
import { replyTracking } from "./replies"
import { contextOf, lookAnswer, openRules, workOf } from "./rules.test-support"
import type { CoreItem } from "./rules.test-support"
import { showItem } from "./shown"
import type { AssistantContext } from "./types"

// Where the owner hides sensitive subjects, every tool goes by the same words and the same patterns
// of theirs. The patterns eido ships for addresses, phone numbers and long numbers are no subject:
// those are hidden as kinds of their own, or not at all.

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

/** A gate that hides sensitive subjects and nothing else, whose core holds one item about this. */
function about(title: string, patterns: Record<string, string>) {
  current = setup()
  openRules(current.db, 0)
  const policy: Policy = {
    ...current.policy,
    sensitivity: {
      ...current.policy.sensitivity,
      patterns: { ...current.policy.sensitivity.patterns, ...patterns },
    },
  }
  const mail = {
    id: "m1",
    addresses: ["ada@example.com"],
    matches: { topics: [], unjudged: [] },
  }
  const fact = { ...mail, sensitive: false, length: 20 }
  const item: CoreItem = {
    fact,
    text: { who: "Ada", names: [], about: title, text: "See the title." },
  }
  const work = workOf((job) =>
    Promise.resolve(
      job.kind === "ask"
        ? {
            status: "answered",
            answer: `It is dry. ${title} is on. Bye.`,
            used: [{ area: "email", ...fact }],
          }
        : job.kind === "reply_tracking"
          ? {
              owed: { count: 1, oldestDays: 2 },
              waiting: { count: 0, oldestDays: null },
              threads: [
                {
                  direction: "owed",
                  counterparty: "Ada",
                  subject: title,
                  days: 2,
                  sensitive: false,
                  see: 100,
                  hide: [],
                  mail,
                },
              ],
            }
          : lookAnswer([item], job)
    )
  )
  return contextOf({ db: current.db, policy }, { work })
}

/** What each way out says of an item with this title. */
const ways: Record<
  string,
  (context: AssistantContext, title: string) => Promise<string>
> = {
  look: async (context) =>
    JSON.stringify(await look({ area: "email" }, context)),
  reply_tracking: async (context) =>
    JSON.stringify(await replyTracking({}, context)),
  ask_local: async (context) =>
    JSON.stringify(await askLocal({ question: "What is on?" }, context)),
  "the lists of to-dos and events": (context, title) => {
    const said = (["todos", "calendar"] satisfies AccessArea[]).map((area) => {
      const shown = showItem(context, area, {
        values: [title],
        facts: { senderKinds: [] },
      })
      return typeof shown === "object" ? shown.text(title) : shown
    })
    return Promise.resolve(JSON.stringify(said))
  },
}

const said = async (
  way: string,
  title: string,
  patterns: Record<string, string> = {}
) => (await ways[way]?.(about(title, patterns), title)) ?? ""

it.each(Object.keys(ways))(
  "invariant: a pattern of the owner's hides what it finds, as their words do, in %s",
  async (way) => {
    const project = { project: "project \\d+" }
    expect(await said(way, "Project 47")).toContain("Project 47")
    expect(await said(way, "Project 47", project)).not.toContain("Project 47")
    expect(await said(way, "Therapy")).not.toContain("Therapy")
  }
)

// An answer goes through one more check, which holds back any that holds such a number.
it.each(Object.keys(ways).filter((way) => way !== "ask_local"))(
  "a phone number is no sensitive subject in %s",
  async (way) => {
    expect(await said(way, "Ring 555-010-1234")).toContain("Ring 555-010-1234")
  }
)
