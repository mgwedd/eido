import { DEFAULT_SUMMARY_CHUNK_TOKENS, summarizeTurns } from "./compact"
import type { CompactDeps, StoredSummary, SummaryStart } from "./compact"
import { fingerprintTurns } from "./fingerprint"
import type { ConversationStore } from "./store"
import type { CompactError, Turn } from "./types"

/** `conversation.digestIdleTtlMinutes`: how long a conversation is idle before its digest is built. */
export const DEFAULT_DIGEST_IDLE_TTL_MINUTES = 60

export type ConversationConfig = { digestIdleTtlMinutes?: number }

export type DigestSweepDeps = {
  queue: CompactDeps["queue"]
  timezone: CompactDeps["timezone"]
  /** The queue for a summary of these turns, when what they hold limits where it may run. */
  queueFor?: (turns: readonly Turn[]) => CompactDeps["queue"]
  now: () => Date
  failures: DigestFailures
  config?: ConversationConfig
}

/** How long a conversation waits after its first failed summary. Each further one doubles it. */
const FIRST_WAIT_MINUTES = 60
const LONGEST_WAIT_MINUTES = 7 * 24 * 60

/**
 * The conversations whose last summary failed, with the turns it was of. A sweep reads and updates
 * it, so one is kept for as long as sweeps run. A restart forgets it, which costs one more try each.
 */
export type DigestFailures = Map<
  string,
  { fingerprint: string; waitMinutes: number; retryAt: number }
>

export type DigestSweepResult = {
  /** Conversations whose digest was stored or replaced. */
  built: string[]
  failed: { conversationId: string; error: CompactError }[]
}

/**
 * The old digest's summary when it covers a leading run of `turns` unchanged, so a resumed
 * conversation's rebuild sends only the turns added since. Turns are only ever added or left out,
 * and leaving one out deletes the digest, so this holds unless the digest came from other turns.
 */
function resumable(
  store: ConversationStore,
  conversationId: string,
  turns: readonly Turn[]
): SummaryStart | undefined {
  const start = store.digestStart(conversationId)
  const digest = store.getConversationDigest(conversationId)
  if (start === undefined || digest === undefined) return undefined
  if (start.coveredTurns <= 0 || start.coveredTurns > turns.length) {
    return undefined
  }
  const covered = fingerprintTurns(turns.slice(0, start.coveredTurns))
  return covered === digest.parentRawFingerprint ? start : undefined
}

/**
 * The conversation's digest as the summary its next question starts from (`compactConversation`),
 * over the turns `turnsForModel` gives.
 * A summary made for a question covers the older turns only; the idle job later folds the rest
 * in, since its fingerprint is not that of the whole transcript.
 */
export function storedSummary(
  store: ConversationStore,
  conversationId: string,
  now: () => Date
): StoredSummary {
  return {
    load: (turns) => resumable(store, conversationId, turns),
    save: async (covered, { text, summary }) => {
      await store.putDigest(
        conversationId,
        text,
        fingerprintTurns(covered),
        now().toISOString(),
        { summary, coveredTurns: covered.length }
      )
    },
    inUse: (turns) => {
      const ids = new Set(
        store.turnsForModel(conversationId).map(({ id }) => id)
      )
      return turns.filter(({ id }) => ids.has(id))
    },
  }
}

/**
 * The idle job: every conversation idle past the TTL with no digest of its current turns for
 * the model gets its final compaction through the background lane, stored as its one digest
 * (superseding an older one). A digest is stamped with the fingerprint of the turns it
 * summarized, so a turn that arrives mid-build leaves it stale rather than wrong. One left out
 * mid-build ends the build, and the next run makes it from what remains. A rebuild
 * folds only the turns added since into the old digest's summary, which may be one that a
 * question in a long conversation left behind (`storedSummary`).
 *
 * A conversation the model cannot summarize is left alone for a wait that grows, or until its turns
 * change. When the model itself is away, the sweep ends there and the next one tries again.
 */
export async function runDigestSweep(
  store: ConversationStore,
  deps: DigestSweepDeps
): Promise<DigestSweepResult> {
  const ttl =
    deps.config?.digestIdleTtlMinutes ?? DEFAULT_DIGEST_IDLE_TTL_MINUTES
  const result: DigestSweepResult = { built: [], failed: [] }
  for (const conversationId of store.dueForDigest(deps.now(), ttl)) {
    const turns = store.turnsForModel(conversationId)
    const fingerprint = fingerprintTurns(turns)
    const failure = deps.failures.get(conversationId)
    const before = failure?.fingerprint === fingerprint ? failure : undefined
    if (before !== undefined && deps.now().getTime() < before.retryAt) continue
    const summarized = await summarizeTurns(
      turns,
      {
        queue: deps.queueFor?.(turns) ?? deps.queue,
        timezone: deps.timezone,
        lane: "background",
        stored: storedSummary(store, conversationId, deps.now),
      },
      DEFAULT_SUMMARY_CHUNK_TOKENS,
      resumable(store, conversationId, turns)
    )
    if (!summarized.ok) {
      if (summarized.error.kind === "left_out") continue
      result.failed.push({ conversationId, error: summarized.error })
      if (summarized.error.kind === "model_away") break
      const waitMinutes = Math.min(
        (before?.waitMinutes ?? FIRST_WAIT_MINUTES / 2) * 2,
        LONGEST_WAIT_MINUTES
      )
      deps.failures.set(conversationId, {
        fingerprint,
        waitMinutes,
        retryAt: deps.now().getTime() + waitMinutes * 60_000,
      })
      continue
    }
    deps.failures.delete(conversationId)
    const stored = await store.putDigest(
      conversationId,
      summarized.text,
      fingerprint,
      deps.now().toISOString(),
      { summary: summarized.summary, coveredTurns: turns.length }
    )
    // One whose turns changed meanwhile is still due, so the next sweep builds it.
    if (stored !== undefined) result.built.push(conversationId)
  }
  return result
}
