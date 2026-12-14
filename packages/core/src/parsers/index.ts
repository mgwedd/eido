// Sandboxed document parsers (#43): MIME, PDF, OCR, text and HTML, and Word, Excel and PowerPoint, each parse in its own short-lived child.
export { createParser } from "./parse-document"
export type { Parser, ParserConfig } from "./parse-document"
export { lookupOffset } from "./offsets"
export { BlobConflictError } from "./store"
export { textMimeForFilename } from "./sniff"
export { DEFAULT_LIMITS } from "./types"
export type {
  FailureReason,
  OffsetEntry,
  OffsetTable,
  ParseFailure,
  ParseLimits,
  ParseResult,
  ParseSuccess,
} from "./types"
