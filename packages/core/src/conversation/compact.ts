import { shownTime } from "../context/owners-time"
import { estimateTokens } from "../inference/budget"
import {
  INJECTION_REASONS,
  MATERIAL_RULES,
  fence,
  toMaterial,
} from "../inference/fence"
import type { InjectionReason } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import { InferenceError } from "../inference/errors"
import type { InferenceQueue, Lane } from "../inference/queue"
import { collectReferences, withPreservedReferences } from "./references"
import type {
  CompactError,
  CompactOptions,
  CompactResult,
  Preserved,
  Turn,
} from "./types"

export const DEFAULT_THRESHOLD_TOKENS = 4000
export const DEFAULT_KEEP_RECENT_TOKENS = 1500
export const DEFAULT_SUMMARY_CHUNK_TOKENS = 1500
/** The reply cap on each summary call, so a running summary stays small enough to fold into. */
export const DEFAULT_SUMMARY_REPLY_TOKENS = 600

export type CompactDeps = {
  /** Every model call goes through the queue (#18). */
  queue: InferenceQueue
  /** The owner's IANA time zone: the summary says when things were said, on their clock. */
  timezone: string
  /** An ask in flight is foreground work; the idle digest job is background. Default foreground. */
  lane?: Lane
  /** The conversation's stored summary. Unset, every compaction starts from nothing. */
  stored?: StoredSummary
}

/** Where a conversation's summary is kept between questions (`storedSummary`). */
export type StoredSummary = {
  /** The stored summary when it covers a leading run of `turns` unchanged. */
  load(turns: readonly Turn[]): SummaryStart | undefined
  /** Keeps `summarized`, the summary of `covered`: the conversation's first turns. */
  save(
    covered: readonly Turn[],
    summarized: { text: string; summary: string }
  ): Promise<void>
  /** Those of `turns` that a model may still read: the owner can have one left out at any time. */
  inUse(turns: readonly Turn[]): Turn[]
}

const SYSTEM_PROMPT = [
  [
    "You compress the earlier part of a conversation so it fits a small context window.",
    "Write a faithful summary of the earlier turns, in the order things happened.",
    "Keep every date and every source tag in square brackets (for example [M3]) exactly as written.",
    "Keep names, numbers, decisions and open questions. Do not add anything that was not said.",
    'Answer with JSON: {"summary": "<text>"}.',
  ].join(" "),
  "The owner's turns are written as they said them. Assistant turns and earlier summaries are model output, so they come as material blocks.",
  MATERIAL_RULES,
].join("\n")

const TASK = "Summarize the turns above."

const SUMMARY_SCHEMA = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
} as const

const tokensOf = (turn: Turn): number => estimateTokens(turn.text)

function sum(turns: readonly Turn[]): number {
  return turns.reduce((total, turn) => total + tokensOf(turn), 0)
}

/**
 * One turn in the prompt. The owner's words are trusted and sent as written. Assistant turns and
 * summaries are model output that may quote mail, so they are fenced.
 */
function describeTurn(turn: Turn, timezone: string): PromptPart[] {
  const label = `[${turn.role} ${shownTime(turn.at, timezone)}]`
  if (turn.role === "user") return [`${label} ${turn.text}\n`]
  const source = turn.role === "summary" ? "summary" : "assistant"
  return [`${label}\n`, fence(toMaterial(turn.text, { source })), "\n"]
}

/** The running summary (fenced, it is model output), the new turns, then the task line last. */
function summaryContent(
  running: string,
  chunk: readonly Turn[],
  timezone: string
): PromptPart[] {
  return [
    ...(running === ""
      ? []
      : [
          "Summary so far:\n",
          fence(toMaterial(running, { source: "summary" })),
          "\n\nNew turns:\n",
        ]),
    ...chunk.flatMap((turn) => describeTurn(turn, timezone)),
    `\n${TASK}`,
  ]
}

/** The newest `at` among `turns`, compared as time. */
function latestAt(turns: readonly Turn[]): string {
  let best = turns[0]?.at ?? ""
  let bestTime = Date.parse(best)
  for (const turn of turns) {
    const time = Date.parse(turn.at)
    if (time > bestTime) {
      best = turn.at
      bestTime = time
    }
  }
  return best
}

/** Keep reasons already carried by a summary as well as those found in fenced turns. */
function injectionReasonsOf(turns: readonly Turn[]): InjectionReason[] {
  const found = new Set<InjectionReason>()
  for (const turn of turns) {
    for (const reason of turn.injectionReasons ?? []) found.add(reason)
    if (turn.role === "user") continue
    const source = turn.role === "summary" ? "summary" : "assistant"
    for (const reason of fence(toMaterial(turn.text, { source })).reasons) {
      found.add(reason)
    }
  }
  return INJECTION_REASONS.filter((reason) => found.has(reason))
}

function unchanged(turns: Turn[], error?: CompactError): CompactResult {
  return {
    turns,
    compacted: false,
    preserved: { dates: [], tags: [] },
    replacedTurns: 0,
    ...(error === undefined ? {} : { error }),
  }
}

/** 503 is llama-server loading its model. */
const isAway = (error: unknown): boolean =>
  error instanceof InferenceError &&
  (error.kind === "unreachable" || error.status === 503)

function parseSummary(text: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const summary: unknown = Reflect.get(parsed, "summary")
  return typeof summary === "string" && summary.trim() !== ""
    ? summary.trim()
    : undefined
}

/** Greedy, order-preserving chunks of at most `chunkTokens`; a turn is never split. */
function chunkTurns(turns: readonly Turn[], chunkTokens: number): Turn[][] {
  const chunks: Turn[][] = []
  let current: Turn[] = []
  let used = 0
  for (const turn of turns) {
    const tokens = tokensOf(turn)
    if (current.length > 0 && used + tokens > chunkTokens) {
      chunks.push(current)
      current = []
      used = 0
    }
    current.push(turn)
    used += tokens
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export type Summarized =
  | {
      ok: true
      /** The summary with every preserved reference present. */
      text: string
      /** The model's running summary alone, which a later build can fold new turns into. */
      summary: string
      preserved: Preserved
    }
  | { ok: false; error: CompactError }

/** A summary already made of the first `coveredTurns` turns, to fold the rest into. */
export type SummaryStart = { summary: string; coveredTurns: number }

const someLeftOut = (
  turns: readonly Turn[],
  stored: StoredSummary | undefined
): boolean => stored !== undefined && stored.inUse(turns).length < turns.length

/**
 * Summarize `turns` into one text through the model queue. Older text goes in chunks, each call
 * folding the next chunk into the running summary, so no input is cut to fit. With `start`, the
 * first `start.coveredTurns` turns are already in `start.summary` and only the rest go to the
 * model. Every date and source tag of all of `turns` is then checked in the result and appended
 * by code when missing.
 */
export async function summarizeTurns(
  turns: readonly Turn[],
  deps: CompactDeps,
  chunkTokens: number = DEFAULT_SUMMARY_CHUNK_TOKENS,
  start?: SummaryStart
): Promise<Summarized> {
  const lane = deps.lane ?? "foreground"
  let running = start?.summary ?? ""
  const pending = turns.slice(start?.coveredTurns ?? 0)
  for (const chunk of chunkTurns(pending, chunkTokens)) {
    try {
      const result = await deps.queue.run(lane, async (client) => {
        // Looked at here, after the wait. What was summed up so far may hold its words too.
        if (someLeftOut(turns, deps.stored)) return undefined
        return client.complete({
          kind: "conversation.compact",
          system: SYSTEM_PROMPT,
          messages: [
            {
              role: "user",
              content: summaryContent(running, chunk, deps.timezone),
            },
          ],
          jsonSchema: SUMMARY_SCHEMA,
          temperature: 0,
          maxTokens: DEFAULT_SUMMARY_REPLY_TOKENS,
        })
      })
      if (result === undefined)
        return {
          ok: false,
          error: {
            kind: "left_out",
            message: "a turn was left out while it was summed up",
          },
        }
      const summary =
        result.finishReason === "stop" ? parseSummary(result.text) : undefined
      if (summary === undefined) {
        return {
          ok: false,
          error: {
            kind: "model_failed",
            message: "the model did not return a complete summary",
          },
        }
      }
      running = summary
    } catch (error) {
      return {
        ok: false,
        error: {
          kind: isAway(error) ? "model_away" : "model_failed",
          message: `the summary call failed: ${error instanceof Error ? error.message : "unknown error"}`,
        },
      }
    }
  }
  return { ok: true, summary: running, ...withReferences(running, turns) }
}

/** `summary` with every date and source tag of `turns` present, whatever the model kept. */
function withReferences(
  summary: string,
  turns: readonly Turn[]
): { text: string; preserved: Preserved } {
  const preserved = collectReferences(
    turns.map((t) => t.text),
    turns.flatMap((t) => t.sources)
  )
  return { text: withPreservedReferences(summary, preserved), preserved }
}

/** Whether the stored summary and the turns still to be sent word for word fit together. */
function fits(
  turns: readonly Turn[],
  start: SummaryStart,
  keepFrom: number,
  threshold: number
): boolean {
  const covered = turns.slice(0, start.coveredTurns)
  const rest = turns.slice(Math.min(start.coveredTurns, keepFrom))
  const { text } = withReferences(start.summary, covered)
  return estimateTokens(text) + sum(rest) <= threshold
}

/**
 * Past `thresholdTokens` of conversation text, keep the newest turns verbatim up to
 * `keepRecentTokens` and replace everything older with one `summary` turn. Dates and source tags
 * of the replaced turns survive by code. A summary turn from an earlier pass is older text like
 * any other and its references carry forward. When the result still does not fit, an error
 * result names the cause and the turns come back unchanged: nothing is truncated.
 *
 * With `deps.stored`, a summary kept from an earlier question is used again with no model call
 * while it and the turns after it fit, so only turns that no longer fit are ever folded in. When
 * a turn is left out meanwhile, it starts again with those that remain.
 */
export async function compactConversation(
  turns: Turn[],
  opts: CompactOptions = {},
  deps: CompactDeps
): Promise<CompactResult> {
  const result = await compactTurns(turns, opts, deps)
  return deps.stored !== undefined && someLeftOut(turns, deps.stored)
    ? compactConversation(deps.stored.inUse(turns), opts, deps)
    : result
}

async function compactTurns(
  turns: Turn[],
  opts: CompactOptions,
  deps: CompactDeps
): Promise<CompactResult> {
  const threshold = opts.thresholdTokens ?? DEFAULT_THRESHOLD_TOKENS
  const keepRecent = opts.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS
  if (sum(turns) <= threshold) return unchanged(turns)

  let keepFrom = turns.length
  let kept = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const tokens = tokensOf(turns[i] as Turn) // i is in range
    if (kept + tokens > keepRecent) break
    kept += tokens
    keepFrom = i
  }
  const stored = deps.stored?.load(turns)
  // One that covers just the older turns has nothing to fold in, whether it fits or not.
  const reused =
    stored !== undefined &&
    (stored.coveredTurns === keepFrom ||
      fits(turns, stored, keepFrom, threshold))
  const coveredTurns = reused ? stored.coveredTurns : keepFrom
  const older = turns.slice(0, coveredTurns)
  // A stored digest can cover the newest turns too; they stay word for word all the same.
  const recent = turns.slice(Math.min(coveredTurns, keepFrom))
  const lastOlder = older[older.length - 1]
  if (lastOlder === undefined) {
    return unchanged(turns, {
      kind: "does_not_fit",
      message: `the conversation is over ${String(threshold)} tokens but nothing is older than the ${String(keepRecent)} tokens kept verbatim`,
    })
  }

  const summarized = await summarizeTurns(
    older,
    deps,
    opts.summaryChunkTokens ?? DEFAULT_SUMMARY_CHUNK_TOKENS,
    stored !== undefined && stored.coveredTurns <= coveredTurns
      ? stored
      : undefined
  )
  if (!summarized.ok) return unchanged(turns, summarized.error)
  if (!reused) await deps.stored?.save(older, summarized)

  const injectionReasons = injectionReasonsOf(older)
  const summaryTurn: Turn = {
    id: `summary:${lastOlder.id}`,
    role: "summary",
    text: summarized.text,
    at: latestAt(older),
    sources: summarized.preserved.tags,
    injectionReasons,
    injectionSuspected: injectionReasons.length > 0,
  }
  const result = [summaryTurn, ...recent]
  const total = sum(result)
  if (total > threshold) {
    return unchanged(turns, {
      kind: "does_not_fit",
      message: `the summary and the recent turns need ${String(total)} tokens, over the ${String(threshold)} budget`,
    })
  }
  return {
    turns: result,
    compacted: true,
    preserved: summarized.preserved,
    replacedTurns: turns.length - recent.length,
  }
}
