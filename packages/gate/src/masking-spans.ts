import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { LABEL, maskTexts } from "./internal/inference/masking"
import type { HideOptions } from "./internal/inference/masking"
import {
  SENSITIVITY_DEFAULT_PATH,
  parseSensitivityConfig,
} from "./internal/sensitivity"
import type { SensitivityPatterns } from "./internal/sensitivity"

// What the masking code finds in the content eval's made-up items, with no model (docs/eval.md,
// "Content eval"). The code is the gate's own and stays internal, and the scoring is core's, which
// the gate cannot import, so the two meet in a file: this writes where each item is masked, and
// `pnpm --filter @eido/core eval-content` scores it.
//
//   pnpm --filter @eido/gate masking-spans -- [--cases <file>] [--out <dir>] [--hide amounts,dates]
//
// `--hide` turns on the kinds a live request leaves readable. It reads made-up items and the
// shipped sensitivity patterns only: no vault, no owner data.

const repoFile = (path: string) =>
  fileURLToPath(new URL(`../../../${path}`, import.meta.url))
const DEFAULT_CASES = repoFile("fixtures/eval/content/cases.json")
/** Where `eval-content` looks when it gets no `--out` either: it runs in packages/core. */
const DEFAULT_OUT = repoFile("packages/core/.eval-results")
export const CODE_SPANS_FILE = "content-code-spans.json"

/** A masked piece of one text, by offsets into it. */
export type MaskedSpan = { start: number; end: number; label: string }

/** Masks each text with the shared table a request gets, and says where the labels went. */
export function maskedSpans(
  texts: readonly string[],
  names: readonly string[],
  patterns: SensitivityPatterns,
  hide: HideOptions = {}
): MaskedSpan[][] {
  const masked = maskTexts(texts, names, patterns, { hide })
  return masked.texts.map((text) => {
    const spans: MaskedSpan[] = []
    let read = 0
    let at = 0
    for (const found of text.matchAll(LABEL)) {
      const original = masked.restore(found[0])
      // The item itself can hold a text that only looks like a label.
      if (original === found[0]) continue
      const start = at + found.index - read
      const end = start + original.length
      spans.push({ start, end, label: found[1] ?? "OTHER" })
      read = found.index + found[0].length
      at = end
    }
    return spans
  })
}

type EvalItem = {
  id: string
  names: readonly string[]
  parts: readonly (readonly [name: string, text: string])[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The parts of a case the masking needs; core checks the rest when it reads the same file. */
function readItems(json: string, source: string): EvalItem[] {
  const value: unknown = JSON.parse(json)
  if (!isRecord(value) || !Array.isArray(value["cases"]))
    throw new Error(`${source}: expected { cases: [...] }`)
  return value["cases"].map((item: unknown, index) => {
    const at = `${source}.cases[${String(index)}]`
    if (!isRecord(item)) throw new Error(`${at}: expected an object`)
    const { id, names, fields, text } = item
    if (typeof id !== "string" || typeof text !== "string" || !isRecord(fields))
      throw new Error(`${at}: expected an id, fields and a text`)
    if (
      !Array.isArray(names) ||
      !names.every((name) => typeof name === "string")
    )
      throw new Error(`${at}.names: expected an array of strings`)
    const parts = Object.entries(fields).map(([name, field]) => {
      if (typeof field !== "string")
        throw new Error(`${at}.fields.${name}: expected a string`)
      return [name, field] as const
    })
    return { id, names, parts: [...parts, ["text", text] as const] }
  })
}

function shippedPatterns(): SensitivityPatterns {
  const source = fileURLToPath(SENSITIVITY_DEFAULT_PATH)
  const parsed = parseSensitivityConfig(
    JSON.parse(readFileSync(source, "utf8")),
    source
  )
  if (!parsed.ok) throw new Error(parsed.errors.join("; "))
  return parsed.config.patterns
}

/** The kinds named in a `--hide` value: "amounts", "dates" or "amounts,dates". */
function readHide(value: string): HideOptions {
  const kinds = value.split(",")
  const unknown = kinds.find((kind) => kind !== "amounts" && kind !== "dates")
  if (unknown !== undefined)
    throw new Error(`--hide takes amounts and dates, not "${unknown}"`)
  return { amounts: kinds.includes("amounts"), dates: kinds.includes("dates") }
}

type Env = Readonly<Record<string, string | undefined>>

/** Writes the spans file and returns its path. */
export function writeMaskingSpans(argv: readonly string[], env: Env): string {
  const flags = new Map<string, string>()
  for (let i = argv[0] === "--" ? 1 : 0; i < argv.length; i++) {
    const arg = argv[i] ?? ""
    if (arg !== "--cases" && arg !== "--out" && arg !== "--hide")
      throw new Error(`unknown argument ${arg}`)
    const value = argv[++i]
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${arg} requires a value`)
    flags.set(arg, value)
  }
  const cases = resolve(
    flags.get("--cases") ?? env["EIDO_EVAL_CONTENT_CASES"] ?? DEFAULT_CASES
  )
  const out = resolve(flags.get("--out") ?? env["EIDO_EVAL_OUT"] ?? DEFAULT_OUT)
  const hidden = flags.get("--hide")
  const hide = hidden === undefined ? {} : readHide(hidden)
  const json = readFileSync(cases, "utf8")
  const patterns = shippedPatterns()
  const spans = Object.fromEntries(
    readItems(json, cases).map(({ id, names, parts }) => {
      const found = maskedSpans(
        parts.map(([, text]) => text),
        names,
        patterns,
        hide
      )
      return [
        id,
        parts.flatMap(([part], index) =>
          (found[index] ?? []).map((span) => ({ part, ...span }))
        ),
      ]
    })
  )
  mkdirSync(out, { recursive: true })
  const file = join(out, CODE_SPANS_FILE)
  writeFileSync(
    file,
    `${JSON.stringify({ cases: createHash("sha256").update(json).digest("hex"), hide: Object.entries(hide).flatMap(([kind, on]) => (on ? [kind] : [])), spans }, null, 2)}\n`
  )
  return file
}

if (import.meta.main) {
  try {
    const file = writeMaskingSpans(process.argv.slice(2), process.env)
    process.stdout.write(`Wrote what the masking code masks to ${file}\n`)
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    )
    process.exitCode = 1
  }
}
