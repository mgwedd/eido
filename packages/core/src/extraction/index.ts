// Extraction pipeline (#46): prefilter, model call, verbatim verification, ledger writes.
export {
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_EXTRACTION_REPLY_TOKENS,
  DEFAULT_TOKEN_BUDGET,
  EXTRACTION_SCHEMA,
  ExtractionError,
  createExtractor,
} from "./pipeline"
export type {
  ExtractOptions,
  ExtractionConfig,
  ExtractionErrorCode,
  Extractor,
  ExtractorDeps,
} from "./pipeline"
export {
  DEFAULT_MAX_PASSAGES,
  DEFAULT_PHRASES,
  DEFAULT_WINDOW_CHARS,
  selectCandidatePassages,
} from "./prefilter"
export type { PrefilterOptions, PrefilterResult } from "./prefilter"
export { defaultFieldConfidence } from "./verify"
export { proposeConfirm } from "./propose-confirm"
export type { ProposeConfirmOptions } from "./propose-confirm"
export type {
  ConfirmCandidate,
  ExtractionLogEvent,
  ExtractionResult,
  ExtractionStatus,
  FieldConfidenceInput,
  FieldScorer,
  Passage,
  ReplyCheck,
} from "./types"
export { extractIngested, isExtractableMime, queuedModelClient } from "./ingest"
export type { ExtractIngestedOptions } from "./ingest"
export {
  BACKFILL_TICK_INTERVAL_MS,
  DEFAULT_BACKFILL_CONFIG,
  createExtractionBackfill,
  findBackfillCandidates,
  parseBackfillConfig,
} from "./backfill"
export type {
  BackfillHooks,
  BackfillTickResult,
  ExtractionBackfill,
  ExtractionBackfillConfig,
} from "./backfill"
