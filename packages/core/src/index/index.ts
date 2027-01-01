export { DEFAULT_DB_PATH, SCHEMA_VERSION, openIndex } from "./schema"
export { checkStoredMail, getCursor, ingestBatch } from "./ingest"
export type {
  Cursor,
  DocumentHeadChange,
  IndexedDocument,
  IngestResult,
  MailAddressRole,
} from "./ingest"
export { purgeSourceRef } from "./purge"
export type { PurgeableSource, PurgeOptions } from "./purge"
export { countMatches, search } from "./search"
export type { SearchHit, SearchQuery } from "./search"
export { getDocumentType, setDocumentType } from "./document-type"
export type { DocumentType, DocumentTypeSource } from "./document-type"
export { MAIL_SIGNAL_KINDS } from "./mail-signals"
export type { MailSignal, MailSignalKind } from "./mail-signals"
