import type { DatabaseSync } from "node:sqlite"
import { createModelClient } from "../inference/client"
import { startStubModelServer } from "../inference/stub-server"
import type { StubModelServer, StubReply } from "../inference/stub-server"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import { buildText } from "../parsers/offsets"
import type { Section } from "../parsers/offsets"
import type { ModelClient } from "../inference/types"
import { EXTRACTION_SCHEMA, createExtractor } from "./pipeline"
import type { ExtractionConfig, Extractor, ExtractorDeps } from "./pipeline"
import { WORD_SEARCH } from "./word-search"

// Synthetic documents only: invented parties, amounts, dates and reference numbers.

export type Harness = {
  db: DatabaseSync
  docId: string
  entityId: string
  server: StubModelServer
  model: ModelClient
  extractor: Extractor
  /** The stored document body the extractor reads. */
  text: string
  /** Rows per ledger table, for before/after comparisons. */
  counts(): Record<string, number>
  close(): Promise<void>
}

/** A reply whose content is `value` as JSON. A high prompt count keeps the truncation tripwire quiet. */
export function jsonReply(value: unknown, extra: StubReply = {}): StubReply {
  return { deltas: [JSON.stringify(value)], promptTokens: 1_000_000, ...extra }
}

export const NOTHING_FOUND = jsonReply({ nothing_found: true, items: [] })

/** One message section per string; a `Section[]` is used as given. */
export function parsedText(input: string | Section[]): {
  text: string
  offsets: ReturnType<typeof buildText>["offsets"]
} {
  const sections: Section[] =
    typeof input === "string"
      ? [{ messageId: "<m1@example.invalid>", lines: input.split("\n") }]
      : input
  return buildText(sections)
}

export async function harness(
  input: string | Section[],
  replies: StubReply[],
  opts: {
    config?: Partial<ExtractionConfig>
    contextTokens?: number
    deps?: Partial<ExtractorDeps>
  } = {}
): Promise<Harness> {
  const { db, property } = await ledgerFixture()
  const { text } = parsedText(input)
  const sections: Section[] =
    typeof input === "string"
      ? [{ messageId: "<m1@example.invalid>", lines: input.split("\n") }]
      : input
  const paged = sections.every((s) => s.page !== undefined)
  const [docId = ""] = addDocs(db, [
    testDoc("doc", {
      entityId: property.id,
      mime: "application/pdf",
      body: text,
      ...(sections[0]?.messageId === undefined
        ? {}
        : { headers: { messageId: sections[0].messageId } }),
      ...(paged
        ? {
            pages: sections.map((s) => ({
              page: s.page ?? 0,
              text: s.lines.join("\n"),
            })),
          }
        : {}),
    }),
  ])
  const server = await startStubModelServer({ replies })
  const model = createModelClient({
    baseUrl: server.url,
    contextTokens: opts.contextTokens ?? 1_000_000,
    maxReplyTokens: 1024,
  })
  const extractor = createExtractor({
    db,
    model,
    config: {
      model: "stub-model",
      classifyDocumentType: false,
      ...opts.config,
    },
    now: () => new Date("2030-01-02T03:04:05.000Z"),
    ...opts.deps,
  })
  const tables = [
    "extractions",
    "extraction_field_confidence",
    "obligations",
    "links",
    "documents",
    "document_text",
    "entities",
    "profile_history",
  ]
  return {
    db,
    docId,
    entityId: property.id,
    server,
    model,
    extractor,
    text,
    counts: () =>
      Object.fromEntries(
        tables.map((table) => [
          table,
          Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.["n"]),
        ])
      ),
    close: () => server.close(),
  }
}

/**
 * Records stored documents as looked through, so the backfill leaves them alone and a test's model
 * replies go to what it tests. Synchronous, to be done before a plane's first backfill tick.
 */
export function markLookedThrough(
  db: DatabaseSync,
  ...docIds: readonly string[]
): void {
  const add = db.prepare(
    `INSERT INTO extractions (doc_id, schema, status, fields_json, model, created_at)
     VALUES (?, ?, 'processed_empty', '{}', ?, '2030-01-01T00:00:00.000Z')`
  )
  for (const docId of docIds) add.run(docId, EXTRACTION_SCHEMA, WORD_SEARCH)
}

/** The chat completion requests the stub received, parsed. */
export function chatRequests(server: StubModelServer): Array<{
  messages: Array<{ role: string; content: string }>
}> {
  return server.completions().map((c) => ({ messages: c.turns }))
}
