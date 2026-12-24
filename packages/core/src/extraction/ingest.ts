import type { IndexedDocument } from "../index/ingest"
import type { InferenceQueue, Lane } from "../inference/queue"
import type { ModelClient } from "../inference/types"
import type { Extractor } from "./pipeline"
import type { ExtractionResult } from "./types"

/**
 * Kinds of ingested documents whose text can hold an obligation: mail messages, PDFs, plain text
 * and notes, Google Docs (stored as the text Drive exports), and images (their text comes from the parser's OCR). Calendar events, Things to-dos
 * and skipped-message markers are structured records, not documents to read.
 */
export function isExtractableMime(mime: string): boolean {
  return (
    mime === "message/rfc822" ||
    mime === "application/pdf" ||
    mime === "application/vnd.google-apps.document" ||
    mime.startsWith("text/") ||
    mime.startsWith("image/")
  )
}

/**
 * A model client whose every call waits its turn on one of the queue's lanes, the background one
 * unless named, so a foreground Ask runs before the next extraction call and is delayed by at most
 * the call already running. An aborted signal drops a call that is still queued.
 */
export function queuedModelClient(
  queue: InferenceQueue,
  lane: Lane = "background"
): ModelClient {
  return {
    complete: (request, opts) =>
      queue.run(
        lane,
        (client) =>
          client.complete(
            request,
            opts?.signal === undefined ? undefined : { signal: opts.signal }
          ),
        opts?.signal === undefined ? undefined : { signal: opts.signal }
      ),
  }
}

/** A full turn of the event loop, so due timers and ready sockets run. A microtask would not. */
const nextTurn = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve))

export type ExtractIngestedOptions = {
  /** Stops before the next document and drops the call still queued. */
  signal?: AbortSignal
  /** Called with each document's result, including `already_processed`. */
  onResult: (docSha256: string, result: ExtractionResult) => void
  /** Called for a document the extractor failed on; the rest of the batch still runs. */
  onError: (docSha256: string, error: unknown) => void
}

/**
 * Extracts each distinct extractable document of a freshly ingested batch, one at a time. The
 * extractor skips a document it has already processed, so a re-ingested version costs nothing.
 * The event loop gets a turn before each document: a skipped one is all synchronous queries, and a
 * batch of them would otherwise hold up the sync's requests until they time out (#1422).
 * Returns how many documents were handed to the extractor.
 */
export async function extractIngested(
  extractor: Pick<Extractor, "extractDocument">,
  documents: readonly IndexedDocument[],
  options: ExtractIngestedOptions
): Promise<number> {
  const { signal, onResult, onError } = options
  // A function, not a value: the signal flips while a document is being extracted.
  const aborted = (): boolean => signal?.aborted === true
  const seen = new Set<string>()
  let attempted = 0
  for (const document of documents) {
    if (aborted()) break
    if (!isExtractableMime(document.mime) || seen.has(document.sha256)) continue
    seen.add(document.sha256)
    await nextTurn()
    if (aborted()) break
    attempted += 1
    try {
      const result = await extractor.extractDocument(
        document.sha256,
        signal === undefined ? undefined : { signal }
      )
      onResult(document.sha256, result)
    } catch (error) {
      if (aborted()) break
      onError(document.sha256, error)
    }
  }
  return attempted
}
