// Test support for memories: a small in-memory store and a scripted model that records what it is
// sent. All memories are invented.
import { ESTIMATE_BOUNDARY, plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceQueue } from "../inference/queue"
import type { InferenceRequest, ModelClient } from "../inference/types"
import type { RememberDeps } from "./capture"
import type { Memory, MemorySaved, MemoryStore } from "./types"

export interface FakeStore extends MemoryStore {
  /** Every write, in order. */
  writes: { did: "save" | "change" | "remove"; text?: string; turn?: string }[]
}

const idOf = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

/** Stands in for the store's own judgement of words that only a rule can carry out. */
const suggestsRule = (text: string): boolean => /\bshare\b/iu.test(text)

/** A store that holds `texts`, newest first, and at most `most` memories. */
export function fakeStore(
  texts: readonly string[] = [],
  most = 100
): FakeStore {
  let next = texts.length
  let memories: Memory[] = texts.map((text, index) => ({
    id: idOf(index + 1),
    text,
    origin: "list",
    savedAt: "2030-01-01T08:00:00.000Z",
    suggestsRule: suggestsRule(text),
  }))
  const writes: FakeStore["writes"] = []
  return {
    writes,
    list: () => memories,
    save: (text, { origin, turn }): Promise<MemorySaved> => {
      const known = memories.find((memory) => memory.text === text)
      if (known !== undefined)
        return Promise.resolve({ ok: true, memory: known, known: true })
      if (memories.length >= most)
        return Promise.resolve({ ok: false, reason: "full" })
      writes.push({ did: "save", text, turn })
      next += 1
      const memory: Memory = {
        id: idOf(next),
        text,
        origin,
        savedAt: "2030-01-02T08:00:00.000Z",
        suggestsRule: suggestsRule(text),
      }
      memories = [memory, ...memories]
      return Promise.resolve({ ok: true, memory })
    },
    change: (id, text, from) => {
      const old = memories.find((memory) => memory.id === id)
      if (old === undefined || (from?.was ?? old.text) !== old.text)
        return Promise.resolve(undefined)
      writes.push({ did: "change", text, turn: from?.turn })
      const memory = { ...old, text, suggestsRule: suggestsRule(text) }
      memories = memories.map((each) => (each.id === id ? memory : each))
      return Promise.resolve({ ok: true, memory, before: old.text })
    },
    remove: (id) => {
      writes.push({ did: "remove" })
      const before = memories.length
      memories = memories.filter((memory) => memory.id !== id)
      return Promise.resolve(memories.length < before)
    },
    used: () => Promise.resolve(),
    usedBy: () => [],
  }
}

/** Stands in for `memoryText` of `memory/text.ts`: a digit run or a password is a secret. */
export const memoryText: RememberDeps["memoryText"] = (raw) => {
  const text = raw.trim()
  if (/\d{4,}|\bpassword is\b/iu.test(text))
    return { ok: false, reason: "secret" }
  return text === "" || text.length > 300
    ? { ok: false, reason: "unusable" }
    : { ok: true, text }
}

export type Answer = string | object | Error

const isList = (given: Answer | Answer[] | undefined): given is Answer[] =>
  Array.isArray(given)

export interface FakeModel {
  client: ModelClient
  queue: InferenceQueue
  requests: InferenceRequest[]
  kinds: () => string[]
  /** All that request `at` holds, as text. */
  prompt: (at: number) => string
}

export const promptOf = (request: InferenceRequest): string =>
  [
    request.system,
    ...request.messages.map(({ content }) =>
      plainContent(content, ESTIMATE_BOUNDARY)
    ),
  ].join("\n")

/** Answers each request with what `answer` returns for its kind; an object is sent as JSON. */
export function fakeModel(
  answer: Partial<Record<InferenceRequest["kind"], Answer | Answer[]>>
): FakeModel {
  const requests: InferenceRequest[] = []
  const seen = new Map<string, number>()
  const client: ModelClient = {
    complete: (request) => {
      requests.push(request)
      const given = answer[request.kind]
      const at = seen.get(request.kind) ?? 0
      seen.set(request.kind, at + 1)
      const list = isList(given) ? given : [given]
      const one = list[Math.min(at, list.length - 1)]
      if (one === undefined)
        return Promise.reject(new Error(`no answer for ${request.kind}`))
      if (one instanceof Error) return Promise.reject(one)
      return Promise.resolve({
        text: typeof one === "string" ? one : JSON.stringify(one),
        estimatedPromptTokens: 1,
        reportedPromptTokens: 1,
        truncationSuspected: false,
        finishReason: "stop",
      })
    },
  }
  return {
    client,
    queue: createInferenceQueue(client),
    requests,
    kinds: () => requests.map(({ kind }) => kind),
    prompt: (at) => {
      const request = requests[at]
      return request === undefined ? "" : promptOf(request)
    },
  }
}

/** What `ask.remember` answers. */
export const picked = (
  items: (string | { words: string; replaces: number })[],
  asks = false
): object => ({
  items: items.map((item) =>
    typeof item === "string" ? { words: item, replaces: null } : item
  ),
  asks,
})
