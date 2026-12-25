// Test support for the access rules in core: a model that reads the real prompts and answers them
// the way the local one does, and synthetic rules and items.
import type { DatabaseSync } from "node:sqlite"
import type {
  AccessArea,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
} from "@eido/schemas"
import { LATEST_EDITION } from "@eido/schemas"
import { ESTIMATE_BOUNDARY, plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type {
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "../inference/types"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import type { Look } from "./look"
import type { AccessModel } from "./model"
import type { AccessRules } from "./rules"
import type { UnaskedMail } from "./senders"
import type { AccessUnit, UnitQuery, UnitReader } from "./units"

/** What the gate says when eido sent nothing without the owner, for all of the mail there is. */
export const nothingUnasked = (): UnaskedMail => ({
  asOf: "9999-12-31T00:00:00.000Z",
  mails: [],
})

export interface FakeModel extends AccessModel {
  client: ModelClient
  requests: InferenceRequest[]
  /** The user turn of each request, as the model reads it. */
  prompts: string[]
  /** How many calls were judgements, and how many summaries. */
  judged: () => number
  summarized: () => number
}

export interface Answers {
  /** How likely "yes" is for a topic, 0 to 1, from its line in the prompt and the item. */
  topic?: (line: string, item: string) => number
  summary?: (item: string, cap: number) => string
  /** Replaces the whole answer to a request. */
  reply?: (request: InferenceRequest, prompt: string) => string | undefined
  /** What happens before every answer, such as waiting or failing. */
  before?: (
    request: InferenceRequest,
    options?: CompleteOptions
  ) => Promise<void> | void
}

const result = (text: string): InferenceResult => ({
  text,
  estimatedPromptTokens: 1,
  reportedPromptTokens: 1,
  truncationSuspected: false,
  finishReason: "stop",
})

/** A reply of yes and no with a probability for each word, in the server's token shape. */
export function judgement(
  words: Readonly<Record<string, readonly ["yes" | "no", number]>>
): InferenceResult {
  const encoder = new TextEncoder()
  const tokens: { bytes: number[]; probability: number }[] = []
  const add = (text: string, probability: number): void => {
    tokens.push({ bytes: [...encoder.encode(text)], probability })
  }
  Object.entries(words).forEach(([key, [word, probability]], i) => {
    add(`${i === 0 ? "{" : ","}"${key}":"`, 1)
    add(word, probability)
    add('"', 1)
  })
  add("}", 1)
  return {
    ...result(
      new TextDecoder().decode(
        new Uint8Array(tokens.flatMap(({ bytes }) => bytes))
      )
    ),
    tokenProbabilities: tokens,
  }
}

/** The text of a prompt's last fenced block. */
const lastBlock = (prompt: string): string => {
  const end = prompt.lastIndexOf("\n</material")
  return prompt.slice(prompt.lastIndexOf("<material", end), end)
}

export function fakeModel(answers: Answers = {}): FakeModel {
  const requests: InferenceRequest[] = []
  const prompts: string[] = []
  const client: ModelClient = {
    async complete(request, options) {
      const prompt = request.messages
        .map((message) => plainContent(message.content, ESTIMATE_BOUNDARY))
        .join("\n")
      requests.push(request)
      prompts.push(prompt)
      await answers.before?.(request, options)
      options?.signal?.throwIfAborted()
      const own = answers.reply?.(request, prompt)
      if (own !== undefined) return result(own)
      if (request.includeTokenProbabilities === true) {
        const lines = [...prompt.matchAll(/^t\d+: .*$/gmu)].map(
          ([line]) => line
        )
        const words: Record<string, readonly ["yes" | "no", number]> = {
          a: ["no", 1],
        }
        for (const line of lines) {
          const yes = answers.topic?.(line, lastBlock(prompt)) ?? 0.01
          words[line.slice(0, line.indexOf(":"))] =
            yes >= 0.5 ? ["yes", yes] : ["no", 1 - yes]
        }
        return judgement({ ...words, z: ["yes", 1] })
      }
      const cap = Number(/at most (\d+) characters/u.exec(prompt)?.[1])
      return result(
        JSON.stringify({
          summary:
            answers.summary?.(lastBlock(prompt), cap) ??
            "A short account of it.",
        })
      )
    },
  }
  return {
    client,
    queue: createInferenceQueue(client, { foregroundHoldMs: 0 }),
    modelId: "test-model",
    contextTokens: 8_192,
    requests,
    prompts,
    judged: () =>
      requests.filter((request) => request.includeTokenProbabilities === true)
        .length,
    summarized: () =>
      requests.filter((request) => request.kind === "digest.summarize").length,
  }
}

export const topicGroup = (
  id: string,
  name: string,
  areas: AccessArea[],
  about = ""
): GateAccessGroup => ({ id, kind: "topic", name, match: [], about, areas })

export const personGroup = (id: string, match: string[]): GateAccessGroup => ({
  id,
  kind: "person",
  name: id,
  match,
  about: "",
  areas: [],
})

export const senderGroup = (id: string, kinds: string[]): GateAccessGroup => ({
  id,
  kind: "sender",
  name: id,
  match: kinds,
  about: "",
  areas: [],
})

export const line = (
  thing: string,
  see: number,
  hide: GateAccessLine["hide"] = [],
  party = "claude"
): GateAccessLine => ({ party, thing, see, hide })

export const layer = (
  lines: GateAccessLine[] = [],
  groups: GateAccessGroup[] = [],
  dial = 0
): GateAccessRules => ({ edition: LATEST_EDITION, dial, groups, lines })

export const rulesOf = (...layers: GateAccessRules[]): AccessRules => ({
  layers,
  terms: SENSITIVE_TERMS,
  flags: [],
})

/** The newest items at the places a query finds, read whole whoever may be given them. */
export async function itemsAt(
  reader: UnitReader,
  query: UnitQuery
): Promise<AccessUnit[]> {
  const found: AccessUnit[] = []
  const never = new AbortController().signal
  for await (const unit of reader.items(query, () => true, never))
    if (found.push(unit) === query.limit) break
  return found
}

/** Everything in the caches of what the model made, for a test that none of it holds a text. */
export const cachedText = (db: DatabaseSync): string =>
  JSON.stringify([
    db.prepare("SELECT * FROM access_items").all(),
    db.prepare("SELECT * FROM access_topics").all(),
    db.prepare("SELECT * FROM access_summaries").all(),
    db.prepare("SELECT * FROM password_finds").all(),
  ])

/** Fills in the version of each item that was last reported, as the gate does when it asks on. */
export function lastSeen() {
  const versions = new Map<string, string>()
  return {
    see: (facts: readonly ({ id: string; version: string } | undefined)[]) => {
      for (const fact of facts)
        if (fact !== undefined) versions.set(fact.id, fact.version)
    },
    fill: <T extends { id: string; version?: string }>(items: readonly T[]) =>
      items.map((item) => ({
        ...item,
        version: item.version ?? versions.get(item.id) ?? "none",
      })),
  }
}
type Unversioned<T> = Omit<T, "version"> & { version?: string }
type Job<F> = F extends (job: infer J, signal: AbortSignal) => unknown
  ? J
  : never
type Items<J> = J extends { items: (infer I)[] }
  ? Omit<J, "items"> & { items: Unversioned<I>[] }
  : never

/** Core's look as the gate uses it: the versions in what it reported go with what it asks next. */
export function asGate(look: Look, seen = lastSeen()) {
  return {
    ...look,
    look: async (job: Job<Look["look"]>, signal: AbortSignal) => {
      const facts = await look.look(job, signal)
      seen.see(facts.items)
      return facts
    },
    texts: (job: Items<Job<Look["texts"]>>, signal: AbortSignal) =>
      look.texts({ ...job, items: seen.fill(job.items) }, signal),
  }
}
