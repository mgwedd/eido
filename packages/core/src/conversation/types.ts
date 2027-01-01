import type { AskReader, AskRoute } from "@eido/schemas"
import type { InjectionReason } from "../inference/fence"

// Conversation types. The raw transcript (user and assistant turns) is authoritative and kept;
// `summary` turns exist only in flight, built per request for the model's small context.

export type TurnRole = "user" | "assistant" | "summary"

export type Turn = {
  id: string
  role: TurnRole
  text: string
  /** ISO 8601. */
  at: string
  /** Source tags used in the turn, for example "M3". */
  sources: string[]
  /** Provenance from fenced model output; summaries carry the union of replaced turns. */
  injectionSuspected?: boolean
  injectionReasons?: readonly InjectionReason[]
  /**
   * The route Ask took for this turn (#1293). Set on an assistant turn; absent on the owner's
   * turns and on turns stored before routing existed.
   */
  route?: AskRoute
  /** The AI outside eido that wrote an assistant turn. Absent, a model on this Mac did. */
  readBy?: AskReader
  /** The AIs outside eido that were sent items for an assistant turn and did not write it. */
  alsoAsked?: readonly AskReader[]
}

/** A conversation's own row: its collection (write-once) and title are set when it is created. */
export type ConversationInfo = {
  id: string
  /** ISO 8601. */
  createdAt: string
  /** ISO 8601. */
  lastActivityAt: string
  /** The collection its search covers; null searches every document. */
  collectionId: string | null
  title: string | null
}

/** A turn as stored: only the roles a person or the model actually produced. */
export type RawTurn = Turn & { role: "user" | "assistant" }

export type CompactOptions = {
  /** Compaction starts above this many estimated tokens. Default 4000. */
  thresholdTokens?: number
  /** Most recent turns kept verbatim up to this many estimated tokens. Default 1500. */
  keepRecentTokens?: number
  /** Older text goes to the model in chunks of at most this many estimated tokens. Default 1500. */
  summaryChunkTokens?: number
}

export type Preserved = { dates: string[]; tags: string[] }

export type CompactErrorKind =
  /** The summary plus the kept turns still exceed the budget. Nothing was cut. */
  | "does_not_fit"
  /** The model call failed, was refused as too large, or answered something unusable. */
  | "model_failed"
  /** A turn was left out while the summary of it was written, so there is none. */
  | "left_out"
  /** The model server gave no answer, or is still loading. This says nothing about the turns. */
  | "model_away"

export type CompactError = { kind: CompactErrorKind; message: string }

export type CompactResult = {
  /** The turns for the model. On an error, the input turns unchanged. */
  turns: Turn[]
  compacted: boolean
  preserved: Preserved
  /** How many turns the summary replaced. */
  replacedTurns: number
  error?: CompactError
}

export type SearchKind = "raw" | "digest"

export type SearchHit = {
  conversationId: string
  turnId?: string
  kind: SearchKind
  /** Matches are wrapped in U+E000 (start) and U+E001 (end). */
  snippet: string
  score: number
}

export type ConversationDigest = {
  conversationId: string
  fingerprint: string
  parentRawFingerprint: string
  text: string
  createdAt: string
}

export type SourceTag = { tag: string; sourceRef: string }
