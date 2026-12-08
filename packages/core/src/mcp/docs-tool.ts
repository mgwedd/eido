import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import type { ParsedArgs, ToolDefinition, ToolResult } from "./registry"

// The `docs` tool (#1163): read-only search over the repo's own markdown, so Ask can answer "how
// does X work" and "what does this setting do" from what is written down. The text is
// owner-authored and ships with the checkout; it is read from disk on each call, which is simpler
// than a build step and cannot go stale. Nothing here is retrieved mail, messages, files or
// calendar material, so the tool stays available in a turn that carries fenced content.

/** The markdown the tool reads, relative to the docs root: `reference/` (#1164), `adr/` and `*.md`. */
const DOC_DIRS = ["reference", "adr"] as const

export const MAX_QUERY_CHARS = 200
export const DEFAULT_LIMIT = 3
export const MAX_LIMIT = 5
/** A section's text in a result is cut here, at a line end where it can be. */
export const MAX_SECTION_CHARS = 1500
const MAX_FILE_BYTES = 1_000_000

export const NOT_DOCUMENTED = "not documented"

export interface DocSection {
  /** The file, relative to the docs root's parent, for example `docs/adr/0009-local-admin-page.md`. */
  file: string
  /** The heading trail, for example `Decision 2: step-up tiers > Tiers`. */
  heading: string
  text: string
}

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "how",
  "i",
  "in",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "the",
  "to",
  "what",
  "when",
  "where",
  "which",
  "why",
  "with",
])

/** Folds a plural or a past tense so "pins" finds "pin" and "lasts" finds "last". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ing")) return word.slice(0, -3)
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2)
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss"))
    return word.slice(0, -1)
  return word
}

function terms(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? []
  return words
    .filter((word) => word.length > 1 && !STOPWORDS.has(word))
    .map(stem)
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/
const FENCE = /^[ \t]{0,3}(```|~~~)/

/** Splits one markdown file into sections at its headings. Headings inside code fences are text. */
export function parseSections(file: string, markdown: string): DocSection[] {
  const sections: DocSection[] = []
  const trail: { level: number; title: string }[] = []
  let heading = path.basename(file)
  let lines: string[] = []
  let fence: string | undefined
  const flush = () => {
    const text = lines.join("\n").trim()
    if (text !== "") sections.push({ file, heading, text })
    lines = []
  }
  for (const line of markdown.split(/\r?\n/)) {
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]
      if (fence === undefined) fence = marker
      else if (fence === marker) fence = undefined
    }
    const match = fence === undefined ? HEADING.exec(line) : null
    if (match === null) {
      lines.push(line)
      continue
    }
    flush()
    const level = match[1]?.length ?? 1
    const title = (match[2] ?? "").trim()
    while ((trail.at(-1)?.level ?? 0) >= level) trail.pop()
    trail.push({ level, title })
    heading = trail.map((entry) => entry.title).join(" > ")
    lines.push(line)
  }
  flush()
  return sections
}

async function markdownFiles(directory: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const found: string[] = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) found.push(...(await markdownFiles(full)))
    else if (entry.isFile() && entry.name.endsWith(".md")) found.push(full)
  }
  return found.sort()
}

/** Every section of the markdown under `root`: its own `*.md` files, `reference/` and `adr/`. */
export async function loadSections(root: string): Promise<DocSection[]> {
  const top = (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(root, entry.name))
  const nested = await Promise.all(
    DOC_DIRS.map((dir) => markdownFiles(path.join(root, dir)))
  )
  const files = [...top.sort(), ...nested.flat()]
  const base = path.basename(root)
  const sections: DocSection[] = []
  for (const file of files) {
    const info = await stat(file)
    if (info.size > MAX_FILE_BYTES) continue
    const relative = `${base}/${path.relative(root, file).split(path.sep).join("/")}`
    sections.push(...parseSections(relative, await readFile(file, "utf8")))
  }
  return sections
}

export interface DocMatch extends DocSection {
  score: number
}

/**
 * The sections that answer `query`, best first. A section counts only when it holds at least half
 * of the query's distinct words (rounded up), in its heading or its text; a heading hit weighs
 * more, and a word found in few sections weighs more than a common one. No match gives an empty
 * list, never the nearest guess.
 */
export function searchSections(
  sections: readonly DocSection[],
  query: string,
  limit: number
): DocMatch[] {
  const wanted = [...new Set(terms(query))]
  if (wanted.length === 0) return []
  const needed = Math.ceil(wanted.length / 2)
  const indexed = sections.map((section) => ({
    section,
    heading: new Set(terms(section.heading)),
    counts: terms(section.text).reduce(
      (map, word) => map.set(word, (map.get(word) ?? 0) + 1),
      new Map<string, number>()
    ),
  }))
  const documentFrequency = (word: string) =>
    indexed.filter((entry) => entry.heading.has(word) || entry.counts.has(word))
      .length
  const weights = new Map(
    wanted.map((word) => [
      word,
      Math.log(1 + sections.length / (1 + documentFrequency(word))),
    ])
  )
  const matches: DocMatch[] = []
  for (const entry of indexed) {
    let matched = 0
    let score = 0
    for (const word of wanted) {
      const inHeading = entry.heading.has(word)
      const count = entry.counts.get(word) ?? 0
      if (!inHeading && count === 0) continue
      matched += 1
      score +=
        (weights.get(word) ?? 0) * (Math.min(count, 5) + (inHeading ? 3 : 0))
    }
    if (matched >= needed) matches.push({ ...entry.section, score })
  }
  return matches
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, limit)
}

function clip(text: string): string {
  if (text.length <= MAX_SECTION_CHARS) return text
  const cut = text.slice(0, MAX_SECTION_CHARS)
  const lineEnd = cut.lastIndexOf("\n")
  return `${lineEnd > MAX_SECTION_CHARS / 2 ? cut.slice(0, lineEnd) : cut}\n[cut]`
}

export interface DocsArgs {
  query: string
  limit: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function parseDocsArgs(args: unknown): ParsedArgs<DocsArgs> {
  if (!isRecord(args))
    return { ok: false, reason: "arguments must be an object" }
  for (const key of Object.keys(args)) {
    if (key !== "query" && key !== "limit")
      return { ok: false, reason: `unknown argument ${key}` }
  }
  const { query, limit } = args
  if (typeof query !== "string" || query.trim() === "")
    return { ok: false, reason: "query must be a non-empty string" }
  if (query.length > MAX_QUERY_CHARS)
    return { ok: false, reason: `query is over ${MAX_QUERY_CHARS} characters` }
  if (limit === undefined)
    return { ok: true, value: { query, limit: DEFAULT_LIMIT } }
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_LIMIT
  )
    return {
      ok: false,
      reason: `limit must be a whole number from 1 to ${MAX_LIMIT}`,
    }
  return { ok: true, value: { query, limit } }
}

export interface DocsToolDeps {
  /** The docs directory: `docs/` of the checkout. */
  root: string
}

export function createDocsTool(deps: DocsToolDeps): ToolDefinition<DocsArgs> {
  return {
    name: "docs",
    kind: "read",
    description:
      "Search Eido's written documentation (reference pages, decision records and guides) and return the matching sections with their file and heading. Use it to answer how something works or what a setting does. A reply of 'not documented' means no page covers it; say so and do not guess.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: MAX_QUERY_CHARS },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
      },
    },
    parse: parseDocsArgs,
    run: async ({ query, limit }): Promise<ToolResult> => {
      const found = searchSections(await loadSections(deps.root), query, limit)
      if (found.length === 0)
        return { type: "text", text: NOT_DOCUMENTED, data: { matches: [] } }
      const matches = found.map(({ file, heading, text }) => ({
        file,
        heading,
        text: clip(text),
      }))
      return {
        type: "text",
        text: matches
          .map((m) => `${m.file} > ${m.heading}\n${m.text}`)
          .join("\n\n---\n\n"),
        data: { matches },
      }
    },
  }
}
