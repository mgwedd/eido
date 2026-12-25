import type { DatabaseSync } from "node:sqlite"
import type { CoreApiCleanNames, GateCleanName } from "@eido/schemas"
import { soundex, tokenize } from "../index/text"
import { fence, MATERIAL_RULES, toMaterial } from "../inference/fence"
import type { InferenceQueue } from "../inference/queue"
import type { InferenceRequest } from "../inference/types"

// The text cleaner's second look. The gate finds what has a shape (amounts, phone numbers, dates);
// a name often has none. Here the names eido already has from the owner's mail and files are
// matched, and the local model reads the text for people, companies and places. It can only add
// names, each must stand in the text, and the text never leaves the Mac: the caller passes a
// queue bound to the local model, and `clean.names` is on no list of kinds a vendor may take.

/** Text per model call. Small, so a small local model misses less and one failure costs little. */
export const CHUNK_LENGTH = 3_000
/** How long the owner waits before the names found so far are used. */
export const NAMES_TIMEOUT_MS = 25_000
const MAX_NAMES = 400
const MAX_NAME_LENGTH = 120
const REPLY_TOKENS = 600

export const CLEAN_NAMES_SYSTEM_PROMPT = [
  "You find names in a text so they can be hidden before the text is shared.",
  'Reply with JSON only: {"people":[],"companies":[],"places":[]}.',
  "people: every person's name, first names and nicknames included. companies: every company, shop, school, clinic, team or other organisation. places: every city, region, country, street, building or venue.",
  "Copy each name exactly as it is written in the text, once. Leave out titles, job names, days, months and common words. Use an empty list when there is none.",
  MATERIAL_RULES,
].join("\n")

const LISTS = {
  people: "Person",
  companies: "Company",
  places: "Place",
} as const satisfies Record<string, GateCleanName["type"]>

const names = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH },
  maxItems: 60,
}

function namesRequest(chunk: string): InferenceRequest {
  return {
    kind: "clean.names",
    system: CLEAN_NAMES_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          "Find the names in this text:\n",
          fence(toMaterial(chunk, { source: "document" })),
        ],
      },
    ],
    jsonSchema: {
      type: "object",
      properties: { people: names, companies: names, places: names },
      required: ["people", "companies", "places"],
      additionalProperties: false,
    },
    maxTokens: REPLY_TOKENS,
    temperature: 0,
  }
}

/** The text in pieces of at most `CHUNK_LENGTH`, cut at a line or a space where there is one. */
export function chunks(text: string): string[] {
  const out: string[] = []
  let rest = text
  while (rest.length > CHUNK_LENGTH) {
    const head = rest.slice(0, CHUNK_LENGTH)
    const half = CHUNK_LENGTH / 2
    const line = head.lastIndexOf("\n")
    const space = head.lastIndexOf(" ")
    const cut = line > half ? line + 1 : space > half ? space + 1 : CHUNK_LENGTH
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest.trim() !== "") out.push(rest)
  return out
}

const words = (value: string) => ` ${tokenize(value).join(" ")} `

/** The names in the model's reply that stand in the text, or undefined when it is not a reply. */
export function readNames(
  reply: string,
  text: string
): GateCleanName[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(reply)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const held = words(text)
  const fields = new Map<string, unknown>(Object.entries(parsed))
  return Object.entries(LISTS).flatMap(([list, type]) => {
    const values = fields.get(list)
    return (Array.isArray(values) ? values : []).flatMap((entry: unknown) => {
      const value = typeof entry === "string" ? entry.trim() : ""
      const said = words(value)
      return value.length >= 2 &&
        value.length <= MAX_NAME_LENGTH &&
        said.trim() !== "" &&
        held.includes(said)
        ? [{ type, value }]
        : []
    })
  })
}

/**
 * The people eido knows from the owner's mail and files whose name stands in the text. A single
 * word counts only where it is written with a capital, because many names are also plain words.
 */
export function knownNames(db: DatabaseSync, text: string): GateCleanName[] {
  const held = words(text)
  const byKey = db.prepare(
    "SELECT DISTINCT name FROM name_keys WHERE phonetic_key = ? LIMIT 500"
  )
  const found = new Set<string>()
  const capitals = new Map<string, string>()
  for (const [word] of text.matchAll(/\p{Lu}[\p{L}\p{M}'\u2019-]+/gu))
    for (const part of tokenize(word))
      if (!capitals.has(part)) capitals.set(part, word)
  const keys = new Set(
    tokenize(text).flatMap((word) => {
      const key = word.length < 2 ? null : soundex(word)
      return key === null ? [] : [key]
    })
  )
  for (const key of keys)
    for (const row of byKey.all(key)) {
      const name = String(row["name"]).trim()
      const parts = tokenize(name)
      if (name.includes("@") || parts.length === 0) continue
      if (parts.length > 1 && held.includes(words(name))) found.add(name)
      else
        for (const part of parts) {
          const word = part.length < 2 ? undefined : capitals.get(part)
          if (word !== undefined) found.add(word)
        }
    }
  return [...found]
    .filter((value) => value.length >= 2 && value.length <= MAX_NAME_LENGTH)
    .map((value) => ({ type: "Person", value }))
}

export interface CleanNamesDeps {
  db: DatabaseSync
  /** A queue bound to the local model; undefined when none is configured. */
  queue?: () => Promise<InferenceQueue>
  timeoutMs?: number
}

/** The names in a text. A model that is slow, down or cut short leaves `complete` false. */
export async function cleanNames(
  text: string,
  deps: CleanNamesDeps
): Promise<CoreApiCleanNames> {
  const found: GateCleanName[] = []
  let complete = deps.queue !== undefined
  if (deps.queue !== undefined) {
    const signal = AbortSignal.timeout(deps.timeoutMs ?? NAMES_TIMEOUT_MS)
    try {
      const queue = await deps.queue()
      for (const chunk of chunks(text)) {
        const result = await queue.run(
          "foreground",
          (client) => client.complete(namesRequest(chunk), { signal }),
          { signal }
        )
        const read = readNames(result.text, chunk)
        if (read === undefined || result.finishReason === "length")
          complete = false
        found.push(...(read ?? []))
      }
    } catch {
      complete = false
    }
  }
  // The model's word for what a name is comes first; the index only knows that it is a name.
  const byName = new Map<string, GateCleanName>()
  for (const name of [...found, ...knownNames(deps.db, text)]) {
    const key = words(name.value)
    if (!byName.has(key)) byName.set(key, name)
  }
  return { names: [...byName.values()].slice(0, MAX_NAMES), complete }
}
