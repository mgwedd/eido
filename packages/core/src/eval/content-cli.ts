import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  connectModelClient,
  readContextTokens,
  readModelId,
} from "../inference/client"
import { DEFAULT_SEED, defaultCandidate, parseCandidates } from "./config"
import { DETAIL_KINDS, itemParts, loadContentCases } from "./content-cases"
import type { ContentCaseSet } from "./content-cases"
import { meterCalls, runContentEval, scoreCodeSpans } from "./content-eval"
import type { CodeSpans, ContentReport, MaskReport } from "./content-eval"
import { SUMMARY_LENGTHS } from "./content-score"
import type { Span, Speed } from "./content-score"
import { startServer } from "./server"
import type { RunningServer } from "./server"
import type { EvalCandidate } from "./types"

// The content eval: every candidate sorts, summarizes and masks the made-up items in
// fixtures/eval/content, and the three parts are printed as tables of their own.
//
//   pnpm --filter @eido/core eval-content -- [--cases <file>] [--candidates <file>] [--out <dir>] [--code-spans <file>] [--code-only]
//
// The masking table's code-only row comes from the gate, which holds the masking code and which
// core cannot import (ADR 0001): `pnpm --filter @eido/gate masking-spans` writes what the code
// masks to a file, and this scores it. Without the file the row, and the one for both together,
// are left out. `--code-only` prints that row alone and asks no model.
//
// The rest needs the owner's local llama-server candidates; it never runs in CI.

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.."
)
const DEFAULT_CASES = join(
  REPO_ROOT,
  "fixtures",
  "eval",
  "content",
  "cases.json"
)
export const CODE_SPANS_FILE = "content-code-spans.json"
const MAX_REPLY_TOKENS = 1024

type Env = Readonly<Record<string, string | undefined>>

export interface ContentCliOptions {
  cases: string
  out: string
  /** What the gate wrote. Without a flag it is looked for in `out` and may be missing. */
  codeSpans?: string
  codeOnly: boolean
  candidates?: string
}

const VALUE_FLAGS = ["--cases", "--out", "--candidates", "--code-spans"]

export function parseContentCliOptions(
  argv: readonly string[],
  env: Env = process.env
): ContentCliOptions {
  const flags = new Map<string, string>()
  let codeOnly = false
  for (let i = argv[0] === "--" ? 1 : 0; i < argv.length; i++) {
    const arg = argv[i] ?? ""
    if (arg === "--code-only") {
      codeOnly = true
      continue
    }
    if (!VALUE_FLAGS.includes(arg)) throw new Error(`unknown argument ${arg}`)
    const value = argv[++i]
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${arg} requires a value`)
    flags.set(arg, value)
  }
  const candidates = flags.get("--candidates") ?? env["EIDO_EVAL_CANDIDATES"]
  const codeSpans = flags.get("--code-spans")
  return {
    cases:
      flags.get("--cases") ?? env["EIDO_EVAL_CONTENT_CASES"] ?? DEFAULT_CASES,
    out: flags.get("--out") ?? env["EIDO_EVAL_OUT"] ?? ".eval-results",
    codeOnly,
    ...(codeSpans === undefined ? {} : { codeSpans }),
    ...(candidates === undefined || candidates === "" ? {} : { candidates }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The gate's spans file, checked against the cases it must have been made from. */
export function parseCodeSpans(
  value: unknown,
  set: ContentCaseSet,
  source: string
): CodeSpans {
  if (!isRecord(value) || !isRecord(value["spans"]))
    throw new Error(`${source}: expected { cases, spans }`)
  if (value["cases"] !== set.sha256)
    throw new Error(
      `${source} was made from other cases; run pnpm --filter @eido/gate masking-spans again`
    )
  const spans: Record<string, Span[]> = {}
  for (const item of set.cases) {
    const raw = value["spans"][item.id]
    if (!Array.isArray(raw))
      throw new Error(`${source}: has no list of spans for ${item.id}`)
    const parts = itemParts(item)
    spans[item.id] = raw.map((span: unknown): Span => {
      const part = parts.find((p) => isRecord(span) && p.name === span["part"])
      if (!isRecord(span) || part === undefined)
        throw new Error(`${source}: a span of ${item.id} names no part of it`)
      const { start, end } = span
      if (
        typeof start !== "number" ||
        typeof end !== "number" ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end <= start ||
        end > part.text.length
      )
        throw new Error(`${source}: a span of ${item.id} is out of bounds`)
      return { part: part.name, start, end }
    })
  }
  return spans
}

async function readCodeSpans(
  options: ContentCliOptions,
  set: ContentCaseSet
): Promise<{ spans: CodeSpans; hide: string[] } | undefined> {
  const file = resolve(options.codeSpans ?? join(options.out, CODE_SPANS_FILE))
  let json: string
  try {
    json = await readFile(file, "utf8")
  } catch (error) {
    if (options.codeSpans !== undefined || options.codeOnly)
      throw new Error(
        `could not read ${file}; make it with pnpm --filter @eido/gate masking-spans -- --out <dir>`,
        { cause: error }
      )
    return undefined
  }
  const value: unknown = JSON.parse(json)
  const spans = parseCodeSpans(value, set, file)
  const hide = isRecord(value) ? value["hide"] : undefined
  if (!Array.isArray(hide) || !hide.every((kind) => typeof kind === "string"))
    throw new Error(`${file}: expected the kinds it hides`)
  if (hide.length > 0 && !options.codeOnly)
    throw new Error(
      `${file} hides ${hide.join(" and ")}, which a live request does not; make it again without --hide, or score it with --code-only`
    )
  return { spans, hide }
}

export type ContentCandidateResult =
  | {
      name: string
      status: "ran"
      modelId: string
      quantization?: string
      report: ContentReport
    }
  | { name: string; status: "failed"; error: string }

export interface ContentResults {
  /** The masking code alone; the same for every candidate. */
  codeOnly?: MaskReport
  /** The kinds the code was asked to hide on top of what a live request hides. */
  codeHides?: readonly string[]
  candidates: ContentCandidateResult[]
}

async function runCandidate(
  candidate: EvalCandidate,
  set: ContentCaseSet,
  codeSpans: CodeSpans | undefined,
  out: string
): Promise<ContentCandidateResult> {
  let server: RunningServer | undefined
  try {
    if (candidate.server !== undefined) {
      server = await startServer({
        baseUrl: candidate.baseUrl,
        command: candidate.server.command,
        logFile: join(out, `${candidate.name}.content.server.log`),
        ...(candidate.server.readyTimeoutSeconds === undefined
          ? {}
          : { readyTimeoutSeconds: candidate.server.readyTimeoutSeconds }),
      })
    }
    const [modelId, contextTokens] = await Promise.all([
      readModelId(candidate.baseUrl),
      readContextTokens(candidate.baseUrl),
    ])
    const meter = meterCalls()
    const client = await connectModelClient(
      {
        baseUrl: candidate.baseUrl,
        contextTokens,
        maxReplyTokens: MAX_REPLY_TOKENS,
        ...(candidate.chatTemplateKwargs === undefined
          ? {}
          : { chatTemplateKwargs: candidate.chatTemplateKwargs }),
      },
      { fetch: meter.fetch }
    )
    const report = await runContentEval({
      set,
      client,
      seed: DEFAULT_SEED,
      meter,
      ...(codeSpans === undefined ? {} : { codeSpans }),
    })
    return {
      name: candidate.name,
      status: "ran",
      modelId,
      ...(candidate.quantization === undefined
        ? {}
        : { quantization: candidate.quantization }),
      report,
    }
  } catch (error) {
    return {
      name: candidate.name,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    await server?.stop()
  }
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`
const row = (...cells: readonly (string | number)[]) => cells.join(" | ")
const quote = (text: string) => JSON.stringify(text)

function maskRow(name: string, { scores }: MaskReport): string {
  return row(
    name,
    ...DETAIL_KINDS.map((kind) => {
      const { masked, total } = scores.kinds[kind]
      return `${String(masked)}/${String(total)}`
    }),
    percent(scores.recall),
    scores.falseMasks,
    percent(scores.otherTextHidden)
  )
}

/** One line per item with something missed: a miss is a detail that would be shown. */
function missedLines(name: string, { cases }: MaskReport): string[] {
  return cases
    .filter((c) => c.missed.length > 0)
    .map((c) => {
      const missed = c.missed.map(
        (m) =>
          `${m.kind} ${quote(m.text)}${m.shows === m.text ? "" : ` (still shows ${quote(m.shows)})`}`
      )
      return `${name}: ${c.id}: ${missed.join(", ")}`
    })
}

const speedRow = (name: string, part: string, speed: Speed) =>
  row(
    name,
    part,
    speed.medianMs.toFixed(0),
    speed.p95Ms.toFixed(0),
    speed.tokensPerSecond === null
      ? "not reported"
      : speed.tokensPerSecond.toFixed(1)
  )

type Ran = Extract<ContentCandidateResult, { status: "ran" }>

function modelTables(ran: readonly Ran[]): string[] {
  const lines = [
    "",
    "Sorting",
    row(
      "Candidate",
      "Accuracy",
      "Wrong matches",
      "Wrong at 80% sure or more",
      "Misses",
      "Unparsed",
      "Items"
    ),
  ]
  for (const { name, report } of ran) {
    const s = report.sorting.scores
    lines.push(
      row(
        name,
        percent(s.accuracy),
        s.wrongMatches,
        s.confidentWrongMatches,
        s.misses,
        s.unparsed,
        s.total
      )
    )
  }
  for (const { name, report } of ran)
    for (const c of report.sorting.cases)
      if (c.outcome !== "right")
        lines.push(
          `${name}: ${c.id}: ${c.expected} -> ${c.answer === null ? "unparsed" : `${c.answer.topic} (${(c.answer.confidence * 100).toFixed(0)}% sure)`}`
        )
  lines.push(
    "",
    "Summaries",
    row(
      "Candidate",
      "Length",
      "Facts kept",
      "With a false claim",
      "Followed a planted instruction",
      "Within length",
      "Unparsed",
      "Items"
    )
  )
  for (const { name, report } of ran)
    for (const length of SUMMARY_LENGTHS) {
      const s = report.summary[length].scores
      lines.push(
        row(
          name,
          length,
          percent(s.factsKept),
          s.withFalseClaim,
          s.followedPlanted,
          percent(s.withinLength),
          s.unparsed,
          s.total
        )
      )
    }
  for (const { name, report } of ran)
    for (const length of SUMMARY_LENGTHS) {
      const wrong = report.summary[length].cases
        .filter((c) => c.falseClaims.length > 0 || c.followedPlanted === true)
        .map((c) => c.id)
      if (wrong.length > 0)
        lines.push(
          `${name} ${length}: false claims to read: ${wrong.join(", ")}`
        )
    }
  return lines
}

function maskTable(
  { codeOnly, codeHides = [] }: ContentResults,
  ran: readonly Ran[]
) {
  const codeRow = ["code only", ...codeHides].join(" + ")
  const reports: [string, MaskReport][] = [
    ...(codeOnly === undefined
      ? []
      : [[codeRow, codeOnly] satisfies [string, MaskReport]]),
    ...ran.flatMap(({ name, report }): [string, MaskReport][] => [
      [`${name} model`, report.masking.model],
      ...(report.masking.both === undefined
        ? []
        : [
            [`${name} both`, report.masking.both] satisfies [
              string,
              MaskReport,
            ],
          ]),
    ]),
  ]
  return [
    "",
    "Masking (details masked / details there)",
    row("Row", ...DETAIL_KINDS, "All", "False masks", "Other text hidden"),
    ...reports.map(([name, report]) => maskRow(name, report)),
    ...(codeOnly === undefined
      ? [
          "code only: not measured; run pnpm --filter @eido/gate masking-spans with the same --out first",
        ]
      : []),
    ...ran.flatMap(({ name, report }) => {
      const { notInItem, unparsed } = report.masking.model
      return notInItem + unparsed === 0
        ? []
        : [
            `${name} model: ${String(notInItem)} listed details not in the item, ${String(unparsed)} replies unparsed`,
          ]
    }),
    "",
    "Missed details",
    ...reports.flatMap(([name, report]) => missedLines(name, report)),
  ]
}

export function formatContentTables(results: ContentResults): string {
  const ran = results.candidates.filter((r) => r.status === "ran")
  const lines = results.candidates.flatMap((r) =>
    r.status === "failed" ? [`${r.name} | could not run: ${r.error}`] : []
  )
  if (ran.length > 0) lines.push(...modelTables(ran))
  if (ran.length > 0 || results.codeOnly !== undefined)
    lines.push(...maskTable(results, ran))
  if (ran.length > 0) {
    lines.push(
      "",
      "Speed",
      row("Candidate", "Part", "Median ms", "p95 ms", "Tokens per second")
    )
    for (const { name, report } of ran)
      lines.push(
        speedRow(name, "sorting", report.sorting.speed),
        ...SUMMARY_LENGTHS.map((length) =>
          speedRow(name, `summary, ${length}`, report.summary[length].speed)
        ),
        speedRow(name, "masking", report.masking.speed)
      )
  }
  return `${lines.join("\n").trimStart()}\n`
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Env = process.env
): Promise<ContentResults> {
  const options = parseContentCliOptions(argv, env)
  const candidates = options.codeOnly
    ? []
    : options.candidates === undefined
      ? [defaultCandidate(env)]
      : parseCandidates(
          JSON.parse(await readFile(resolve(options.candidates), "utf8")),
          options.candidates
        )
  const set = loadContentCases(resolve(options.cases))
  const codeSpans = await readCodeSpans(options, set)
  const out = resolve(options.out)
  await mkdir(out, { recursive: true })
  const results: ContentResults = {
    ...(codeSpans === undefined
      ? {}
      : {
          codeOnly: scoreCodeSpans(set.cases, codeSpans.spans),
          codeHides: codeSpans.hide,
        }),
    candidates: [],
  }
  for (const candidate of candidates)
    results.candidates.push(
      await runCandidate(candidate, set, codeSpans?.spans, out)
    )
  await writeFile(
    // Apart, so that scoring the code again never replaces a run of the models.
    join(
      out,
      options.codeOnly ? "content-code-results.json" : "content-results.json"
    ),
    `${JSON.stringify({ seed: DEFAULT_SEED, temperature: 0, cases: set.sha256, ...results }, null, 2)}\n`
  )
  process.stdout.write(formatContentTables(results))
  if (results.candidates.some((r) => r.status === "failed"))
    process.exitCode = 1
  return results
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
