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
  now: () => Date
  config?: ConversationConfig
}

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
  }
}

/**
 * The idle job: every conversation idle past the TTL with no digest of its current turns for
 * the model gets its final compaction through the background lane, stored as its one digest
 * (superseding an older one). A digest is stamped with the fingerprint of the turns it
 * summarized, so a turn that arrives mid-build leaves it stale rather than wrong. One left out
 * mid-build has the digest refused, and the next run builds it from what remains. A rebuild
 * folds only the turns added since into the old digest's summary, which may be one that a
 * question in a long conversation left behind (`storedSummary`).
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
    const summarized = await summarizeTurns(
      turns,
      { queue: deps.queue, lane: "background" },
      DEFAULT_SUMMARY_CHUNK_TOKENS,
      resumable(store, conversationId, turns)
    )
    if (!summarized.ok) {
      result.failed.push({ conversationId, error: summarized.error })
      continue
    }
    const stored = await store.putDigest(
      conversationId,
      summarized.text,
      fingerprintTurns(turns),
      deps.now().toISOString(),
      { summary: summarized.summary, coveredTurns: turns.length }
    )
    if (stored !== undefined) result.built.push(conversationId)
  }
  return result
}
