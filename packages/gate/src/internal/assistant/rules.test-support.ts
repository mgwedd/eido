import type { DatabaseSync } from "node:sqlite"
import type {
  AccessAct,
  AccessHide,
  GateAccessLine,
  GateAccessRules,
  GateAssistantChanges,
  GateAssistantLookFacts,
  GateAssistantLookTexts,
  GateAssistantReplyTracking,
  GateMessagesAllowlist,
  GateThingsTodoItem,
  SensitiveWords,
} from "@eido/schemas"
import {
  ACCESS_AREAS,
  ACCESS_DIAL,
  ACCESS_HIDES,
  searchWords,
  viewHolds,
  viewItem,
  wordsWritten,
} from "@eido/schemas"
import { decideItem, REMOTE_ASSISTANT } from "../decisions/places"
import { accessState } from "../access/layers"
import {
  prepareMessagesAllowlist,
  setMessagesAllowlist,
} from "../messages/allowlist"
import { CONVERSATIONS } from "../messages/fake-messages-reader.test-support"
import { controlAuthorization, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { factsOf } from "./shown"
import type { AssistantContext } from "./types"
import type { AssistantWork, WorkJob } from "./work"

// The rules most assistant tests start from: every area open word for word with private subjects
// left out, and the same act everywhere. A test about the rules themselves signs its own.

export function openRules(
  db: DatabaseSync,
  act: AccessAct,
  {
    see = 100,
    hide = ["sensitive"],
  }: { see?: number; hide?: AccessHide[] } = {}
): void {
  signedAccess(db, {
    lines: ACCESS_AREAS.map((area) => ({
      party: REMOTE_ASSISTANT,
      thing: `area:${area}`,
      see,
      hide,
      act,
    })),
  })
}

/** Rules for email: what holds for every one, and a line for some addresses or domains. */
export function mailRules(
  every: AccessAct,
  { allow = [], ask = [] }: { allow?: string[]; ask?: string[] } = {}
): GateAccessRules {
  const listed = [
    ...allow.map((match) => ({ match, act: 2 as const })),
    ...ask.map((match) => ({ match, act: 1 as const })),
  ].map((entry, index) => ({ ...entry, id: `listed-${String(index)}` }))
  return {
    edition: 1,
    dial: 0,
    groups: listed.map(({ id, match }) => ({
      id,
      name: match,
      kind: match.includes("@") ? "person" : "company",
      about: "",
      match: [match],
      areas: ["email"],
    })),
    lines: [
      { party: REMOTE_ASSISTANT, thing: "area:email", act: every },
      ...listed.map(({ id, act }) => ({
        party: REMOTE_ASSISTANT,
        thing: `group:${id}`,
        act,
      })),
    ],
  }
}

/** Signs which conversations are open, as the owner does. */
export function openConversations(
  db: DatabaseSync,
  open: GateMessagesAllowlist
): void {
  const known = new Set(CONVERSATIONS.map(({ guid }) => guid))
  setMessagesAllowlist(
    db,
    open,
    controlAuthorization(db, prepareMessagesAllowlist(db, open, known))
  )
}

/** What a call from the remote assistant gets on this gate, which has nothing to read. */
export function contextOf(
  s: Pick<Setup, "db" | "policy">,
  extra: Partial<AssistantContext> = {}
): AssistantContext {
  return {
    db: s.db,
    policy: s.policy,
    party: REMOTE_ASSISTANT,
    access: () => accessState(s.db),
    dataPlane: () => ({ status: 404, body: {} }),
    now: () => Date.now(),
    ...extra,
  }
}

let calls = 0
/**
 * The arguments of a call as a client sends them: a proposing tool also gets a key of its own. A
 * group carries one for each of its calls instead, which the test gives.
 */
export function keyed(
  tool: string,
  args: Record<string, unknown> = {}
): Record<string, unknown> {
  if (!tool.startsWith("propose_") || tool === "propose_group") return args
  calls += 1
  return { request_key: `test-call-${String(calls)}`, ...args }
}

/** A work channel whose core answers each job with `reply`. */
export function workOf(reply: AssistantWork["ask"]): AssistantWork {
  return { ask: reply, route: () => undefined, stop: () => undefined }
}

/** An item as core holds it: what it reports of it, and every part of its text. */
export type CoreItem = {
  fact: Omit<GateAssistantLookFacts["items"][number], "version">
  text: Omit<GateAssistantLookTexts["items"][number], "id">
}

/** What core reports of an item, in the one version these tests have of it. */
export const reported = ({ fact }: Pick<CoreItem, "fact">) => ({
  ...fact,
  version: `${fact.id} now`,
})

/**
 * Core's answers to `look`, over items listed newest first. It pages them, or finds a search's words
 * in the reader's view of each, and gives every part it has of what it is asked for, more than was
 * asked. It leaves out nothing for the rules' sake: the gate has to.
 */
export function lookAnswer(
  items: readonly CoreItem[],
  job: WorkJob,
  sensitive: SensitiveWords = { terms: {}, flags: [] }
): unknown {
  if (job.kind === "look") {
    const words = searchWords(job.about)
    const held = ({ fact, text }: CoreItem): number => {
      const { id, partOf, matches, titled } = fact
      const own = wordsWritten(
        job.apart,
        { area: job.area, id, titled, changed: text.when, within: partOf },
        words
      )
      if (own !== undefined) return own
      const level = decideItem(job.layers, job.party, {
        area: job.area,
        id,
        ...(partOf === undefined ? {} : { partOf }),
        facts: factsOf(fact),
        matches,
      })
      const view = viewItem({ id, ...text }, level, sensitive)
      return typeof view === "object" ? viewHolds(view, words) : 0
    }
    const found =
      words.length === 0
        ? items.map(reported)
        : items
            .map((item) => ({ ...reported(item), words: held(item) }))
            .filter((fact) => fact.words > 0)
            .sort((a, b) => b.words - a.words)
    const from = job.skip ?? 0
    return {
      items: found.slice(from, from + job.limit),
      more: found.length > from + job.limit,
    }
  }
  if (job.kind !== "look_texts") throw new Error(job.kind)
  return {
    items: items
      .filter(({ fact }) => job.items.some(({ id }) => id === fact.id))
      .map(({ fact, text }) => ({ id: fact.id, ...text })),
  }
}

/** Core's list of changes: each mail and to-do as it is, in the order they came. */
export const changesAnswer = (
  mails: readonly CoreItem[],
  todos: readonly GateThingsTodoItem[],
  { areas }: Extract<WorkJob, { kind: "changes" }>
): GateAssistantChanges => ({
  feed: "11111111-1111-4111-8111-111111111111",
  sources: [],
  areas: areas.map(({ area, after = 0 }) => {
    const items =
      area === "email"
        ? mails.map((mail) => ({ id: mail.fact.id, fact: reported(mail) }))
        : area === "todos"
          ? todos.map((item) => ({ id: item.id, todo: item }))
          : []
    return {
      area,
      upTo: items.length,
      more: false,
      items: items
        .map((item, i) => ({ seq: i + 1, ...item }))
        .filter(({ seq }) => seq > after),
    }
  }),
})

type Thread = GateAssistantReplyTracking["threads"][number]

/** A thread that waits for a reply, as core sends it where every word of its one mail is open. */
export const threadOf = (extra: Partial<Thread> = {}): Thread => ({
  direction: "owed",
  counterparty: null,
  subject: null,
  days: 1,
  sensitive: false,
  see: 100,
  hide: [],
  mail: {
    id: "m1",
    addresses: extra.person === undefined ? [] : [extra.person.address],
    matches: { topics: [], unjudged: [] },
  },
  ...extra,
})

/** The same numbers every run, so a failure can be found again. */
export function dice(seed: number) {
  let state = seed
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
  return {
    pick: <T>(from: readonly T[]): T => {
      const found = from[Math.floor(next() * from.length)]
      if (found === undefined) throw new Error("nothing to pick")
      return found
    },
    some: <T>(from: readonly T[]): T[] => from.filter(() => next() < 0.4),
    chance: (of: number) => next() < of,
  }
}

const SEES = [0, 1, 10, 11, 20, 21, 29, 30, 60, 95, 96, 100]

/** Rules nobody would draw: any line anywhere, a person and a topic, items, overlaps. */
export function oddRules(seed: number): GateAccessRules {
  const { pick, some, chance } = dice(seed)
  const groups: GateAccessRules["groups"] = [
    {
      id: "ada",
      kind: "person",
      name: "Ada",
      match: ["ada@example.com"],
      about: "",
      areas: [],
    },
    {
      id: "codes",
      kind: "topic",
      name: "Codes",
      match: [],
      about: "passwords and sign-in codes",
      areas: [...ACCESS_AREAS],
    },
  ]
  const things = [
    ...ACCESS_AREAS.map((area) => `area:${area}`),
    "group:ada",
    "group:codes",
    "item:todos:t1",
    "item:todos:p1",
    "item:todos:a1",
    "item:todos:r1",
    "item:todos:l1",
    "item:email:m1",
    "item:calendar:e1",
    "item:calendar:c1",
  ]
  return {
    edition: 1,
    dial: pick([...ACCESS_DIAL.keys()]),
    groups,
    lines: some(things).flatMap((thing): GateAccessLine[] => {
      const read = chance(0.8)
      const act = chance(0.8)
      return read || act
        ? [
            {
              party: REMOTE_ASSISTANT,
              thing,
              ...(read ? { see: pick(SEES), hide: some(ACCESS_HIDES) } : {}),
              ...(act ? { act: pick([0, 1, 2] as const) } : {}),
            },
          ]
        : []
    }),
  }
}

export const ALL_OPEN: GateAccessRules = {
  edition: 1,
  dial: ACCESS_DIAL.length - 1,
  groups: [],
  lines: ACCESS_AREAS.map((area) => ({
    party: REMOTE_ASSISTANT,
    thing: `area:${area}`,
    see: 100,
    hide: [],
    act: 2,
  })),
}

/** The dial at each setting, every line open, and rules drawn at random, for a promise to hold under. */
export const RULES: [string, GateAccessRules][] = [
  ...ACCESS_DIAL.map(({ name }, dial): [string, GateAccessRules] => [
    `the dial at ${name}`,
    { edition: 1, dial, groups: [], lines: [] },
  ]),
  ["every line open to every word", ALL_OPEN],
  ...Array.from({ length: 24 }, (_, i): [string, GateAccessRules] => [
    `odd rules ${String(i + 1)}`,
    oddRules(i + 1),
  ]),
]
