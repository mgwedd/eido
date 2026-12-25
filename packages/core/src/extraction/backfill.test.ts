import type { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { ingestBatch } from "../index/ingest"
import { InferenceError } from "../inference/errors"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceResult, ModelClient } from "../inference/types"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import { insertExtraction } from "../ledger/store"
import {
  BACKFILL_TICK_INTERVAL_MS,
  DEFAULT_BACKFILL_CONFIG,
  createExtractionBackfill,
  findBackfillCandidates,
  parseBackfillConfig,
} from "./backfill"
import type { BackfillHooks } from "./backfill"
import { NOTHING_FOUND } from "./extraction.test-support"
import { queuedModelClient } from "./ingest"
import { EXTRACTION_SCHEMA, createExtractor } from "./pipeline"
import type { Extractor } from "./pipeline"
import { startStubModelServer } from "../inference/stub-server"
import { createModelClient } from "../inference/client"
import type { StubModelServer } from "../inference/stub-server"
import type { ExtractionResult } from "./types"
import { FIRST_WORD_SEARCH, WORD_SEARCH } from "./word-search"

// Synthetic documents only.

const NOW = new Date("2030-06-01T12:00:00.000Z")
const day = (daysAgo: number): string =>
  new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString()

const INVOICE = [
  "Invoice INV-2041 from Example Supply Co.",
  "Payment of $4,800.00 is due by March 15, 2031.",
].join("\n")

function resultOf(
  docId: string,
  status: ExtractionResult["status"]
): ExtractionResult {
  return {
    docId,
    status,
    proposed: 0,
    verified: 0,
    needsConfirmation: 0,
    dropped: 0,
    passagesRead: 0,
    passagesTotal: 0,
    summary: "",
    confirmations: [],
    obligationIds: [],
    injectionReasons: [],
  }
}

/** The `doc_id` of every `extractions` row, sorted. */
function extractedDocs(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT doc_id FROM extractions ORDER BY doc_id")
    .all()
    .map((row) => String(row["doc_id"]))
    .sort()
}

async function markExtracted(db: DatabaseSync, docId: string): Promise<void> {
  await insertExtraction(db, {
    docId,
    schema: EXTRACTION_SCHEMA,
    status: "processed_empty",
    model: "stub-model",
    createdAt: NOW.toISOString(),
  })
}

function noopHooks(): BackfillHooks & {
  failures: Array<[string, string, number]>
  results: string[]
} {
  const failures: Array<[string, string, number]> = []
  const results: string[] = []
  return {
    failures,
    results,
    onResult: (docId) => results.push(docId),
    onFailure: (docId, reason, count) => failures.push([docId, reason, count]),
  }
}

describe("parseBackfillConfig", () => {
  it("keeps the defaults for an empty object, which leave the backfill off", () => {
    expect(parseBackfillConfig("{}")).toEqual({
      enabled: false,
      perTick: 5,
      maxAgeDays: 30,
    })
    expect(DEFAULT_BACKFILL_CONFIG.enabled).toBe(false)
  })

  it("takes each value it is given", () => {
    expect(
      parseBackfillConfig('{"enabled":true,"perTick":12,"maxAgeDays":90}')
    ).toEqual({ enabled: true, perTick: 12, maxAgeDays: 90 })
  })

  it("accepts the largest limits", () => {
    expect(parseBackfillConfig('{"perTick":100,"maxAgeDays":3650}')).toEqual({
      enabled: false,
      perTick: 100,
      maxAgeDays: 3650,
    })
  })

  it.each([
    "not json",
    "[]",
    "null",
    '{"enabled":"yes"}',
    '{"enabled":1}',
    '{"perTick":0}',
    '{"perTick":101}',
    '{"perTick":2.5}',
    '{"perTick":"5"}',
    '{"maxAgeDays":0}',
    '{"maxAgeDays":3651}',
    '{"enable":true}',
  ])("refuses %s", (raw) => {
    expect(() => parseBackfillConfig(raw)).toThrow(
      "EIDO_EXTRACTION_BACKFILL_CONFIG"
    )
  })

  it("ticks every five minutes", () => {
    expect(BACKFILL_TICK_INTERVAL_MS).toBe(300_000)
  })
})

describe("findBackfillCandidates", () => {
  it("returns extractable documents without an extraction, newest first, within the age bound", async () => {
    const { db, property } = await ledgerFixture()
    const entityId = property.id
    const [recent, newest, old, extracted, todo] = addDocs(db, [
      testDoc("recent", { entityId, occurredAt: day(3) }),
      testDoc("newest", { entityId, occurredAt: day(1), mime: "text/plain" }),
      testDoc("old", { entityId, occurredAt: day(45) }),
      testDoc("extracted", { entityId, occurredAt: day(2) }),
      testDoc("todo", {
        entityId,
        occurredAt: day(2),
        mime: "application/x-eido-things-todo",
      }),
    ])
    await markExtracted(db, extracted ?? "")
    const since = new Date(NOW.getTime() - 30 * 86_400_000)

    const found = findBackfillCandidates(db, { recent: NOW, since, limit: 10 })

    expect(found).toEqual([newest, recent])
    expect(found).not.toContain(old)
    expect(found).not.toContain(extracted)
    expect(found).not.toContain(todo)
  })

  it("dates a document with no ISO occurred_at by when it was ingested", async () => {
    const { db, property } = await ledgerFixture()
    const [rfc] = addDocs(db, [
      testDoc("rfc", {
        entityId: property.id,
        occurredAt: "Tue, 4 Mar 2031 10:00:00 +0000",
      }),
    ])
    expect(
      findBackfillCandidates(db, { recent: NOW, since: new Date(0), limit: 5 })
    ).toEqual([rfc])
    expect(
      findBackfillCandidates(db, {
        recent: NOW,
        since: new Date(Date.now() + 86_400_000),
        limit: 5,
      })
    ).toEqual([])
  })

  it("stops at the limit and passes over skipped documents", async () => {
    const { db, property } = await ledgerFixture()
    const [a, b, c, d] = addDocs(
      db,
      ["a", "b", "c", "d"].map((id, index) =>
        testDoc(id, { entityId: property.id, occurredAt: day(index + 1) })
      )
    )
    const since = new Date(0)
    expect(
      findBackfillCandidates(db, { recent: NOW, since, limit: 2 })
    ).toEqual([a, b])
    expect(
      findBackfillCandidates(db, {
        recent: NOW,
        since,
        limit: 2,
        skip: new Set([a ?? ""]),
      })
    ).toEqual([b, c])
    expect(
      findBackfillCandidates(db, { recent: NOW, since, limit: 0 })
    ).toEqual([])
    expect(d).toBeDefined()
  })
})

describe("createExtractionBackfill", () => {
  let server: StubModelServer | undefined
  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  it("writes extractions rows for stored documents that never had one and leaves an extracted one alone", async () => {
    const { db, property } = await ledgerFixture()
    const entityId = property.id
    const [first, second, extracted] = addDocs(db, [
      testDoc("first", {
        entityId,
        body: INVOICE,
        mime: "application/pdf",
        occurredAt: day(1),
      }),
      testDoc("second", {
        entityId,
        body: INVOICE,
        mime: "application/pdf",
        occurredAt: day(2),
      }),
      testDoc("extracted", {
        entityId,
        body: INVOICE,
        mime: "application/pdf",
        occurredAt: day(3),
      }),
    ])
    await markExtracted(db, extracted ?? "")
    const rowBefore = db
      .prepare("SELECT id, created_at FROM extractions WHERE doc_id = ?")
      .get(extracted ?? "")

    server = await startStubModelServer({ replies: [NOTHING_FOUND] })
    const extractor = createExtractor({
      db,
      model: createModelClient({
        baseUrl: server.url,
        contextTokens: 1_000_000,
        maxReplyTokens: 1024,
      }),
      config: { model: "stub-model", classifyDocumentType: false },
      now: () => NOW,
    })
    const hooks = noopHooks()
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 10, maxAgeDays: 30 },
      hooks,
      () => NOW
    )

    const tick = await backfill.tick(() => Promise.resolve(extractor))

    expect(tick).toEqual({ attempted: 2, extracted: 2, failed: 0 })
    expect(extractedDocs(db)).toEqual(
      [extracted ?? "", first ?? "", second ?? ""].sort()
    )
    expect(server.completions()).toHaveLength(2)
    expect(
      db
        .prepare("SELECT id, created_at FROM extractions WHERE doc_id = ?")
        .all(extracted ?? "")
    ).toEqual([rowBefore])
    expect(hooks.results).toEqual([first ?? "", second ?? ""])
  })

  it("does not build the extractor when there is nothing to extract", async () => {
    const { db } = await ledgerFixture()
    let built = 0
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 5, maxAgeDays: 30 },
      noopHooks(),
      () => NOW
    )
    const tick = await backfill.tick(() => {
      built += 1
      return Promise.reject(new Error("model not needed"))
    })
    expect(tick).toEqual({ attempted: 0, extracted: 0, failed: 0 })
    expect(built).toBe(0)
  })

  /** An extractor that records its calls and fails the documents `failing` names. */
  function recordingExtractor(
    db: DatabaseSync,
    failing: Map<string, () => Promise<ExtractionResult>>
  ): { extractor: Pick<Extractor, "extractDocument">; calls: string[] } {
    const calls: string[] = []
    return {
      calls,
      extractor: {
        extractDocument: async (docId) => {
          calls.push(docId)
          const fail = failing.get(docId)
          if (fail !== undefined) return fail()
          await markExtracted(db, docId)
          return { ...resultOf(docId, "ok"), passagesRead: 1 }
        },
      },
    }
  }

  async function fourDocs(): Promise<{
    db: DatabaseSync
    ids: [string, string, string, string]
  }> {
    const { db, property } = await ledgerFixture()
    const [a = "", b = "", c = "", d = ""] = addDocs(
      db,
      ["a", "b", "c", "d"].map((id, index) =>
        testDoc(id, { entityId: property.id, occurredAt: day(index + 1) })
      )
    )
    return { db, ids: [a, b, c, d] }
  }

  it("takes at most perTick documents a tick, newest first, and carries on with the next ones", async () => {
    const { db, ids } = await fourDocs()
    const { extractor, calls } = recordingExtractor(db, new Map())
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 3, maxAgeDays: 30 },
      noopHooks(),
      () => NOW
    )

    await backfill.tick(() => Promise.resolve(extractor))
    expect(calls).toEqual([ids[0], ids[1], ids[2]])
    await backfill.tick(() => Promise.resolve(extractor))
    expect(calls).toEqual([ids[0], ids[1], ids[2], ids[3]])
    expect(extractedDocs(db)).toEqual([...ids].sort())
  })

  it("keeps going past a failing document and retries it on a later tick", async () => {
    const { db, ids } = await fourDocs()
    const [newest, second, third, fourth] = ids
    let broken = true
    const failing = new Map([
      [
        newest,
        (): Promise<ExtractionResult> =>
          broken
            ? Promise.reject(new Error("model unreachable"))
            : markExtracted(db, newest).then(() => resultOf(newest, "ok")),
      ],
    ])
    const { extractor, calls } = recordingExtractor(db, failing)
    const hooks = noopHooks()
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 2, maxAgeDays: 30 },
      hooks,
      () => NOW
    )
    const run = () => backfill.tick(() => Promise.resolve(extractor))

    // Tick 1: the newest fails, the next one still runs.
    expect(await run()).toEqual({ attempted: 2, extracted: 1, failed: 1 })
    expect(calls).toEqual([newest, second])
    expect(hooks.failures).toEqual([[newest, "model unreachable", 1]])

    // Tick 2: it is backing off, so the slots go to the documents behind it.
    expect(await run()).toEqual({ attempted: 2, extracted: 2, failed: 0 })
    expect(calls.slice(2)).toEqual([third, fourth])

    // Tick 3: its back-off is over; with the model back, it is extracted.
    broken = false
    expect(await run()).toEqual({ attempted: 1, extracted: 1, failed: 0 })
    expect(calls.slice(4)).toEqual([newest])
    expect(extractedDocs(db)).toEqual([...ids].sort())
  })

  it("backs a document that keeps failing off for longer each time, without ever blocking the rest", async () => {
    const { db, ids } = await fourDocs()
    const [poison, ...rest] = ids
    const failing = new Map([
      [poison, (): Promise<ExtractionResult> => Promise.reject(new Error("x"))],
    ])
    const { extractor, calls } = recordingExtractor(db, failing)
    const hooks = noopHooks()
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 1, maxAgeDays: 30 },
      hooks,
      () => NOW
    )
    const attemptsOfPoison = (): number[] => {
      const ticks: number[] = []
      calls.forEach((docId, index) => {
        if (docId === poison) ticks.push(index)
      })
      return ticks
    }

    for (let tick = 0; tick < 8; tick += 1) {
      await backfill.tick(() => Promise.resolve(extractor))
    }

    // Tick 1 fails it and backs it off 2 ticks, so tick 2 extracts another document. Tick 3
    // retries it and backs it off 4 ticks: ticks 4 and 5 extract the last two, tick 6 finds only
    // the skipped one and makes no call, tick 7 retries it, and tick 8 skips it again.
    expect(attemptsOfPoison()).toEqual([0, 2, 5])
    expect(hooks.failures.map(([, , failures]) => failures)).toEqual([1, 2, 3])
    expect(extractedDocs(db)).toEqual([...rest].sort())
  })

  it("counts a document that ends with no extractions row as a failure and tries it again later", async () => {
    const { db, ids } = await fourDocs()
    const [newest] = ids
    const { extractor, calls } = recordingExtractor(
      db,
      new Map([
        [
          newest,
          () => Promise.resolve(resultOf(newest, "model_output_rejected")),
        ],
      ])
    )
    const hooks = noopHooks()
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 1, maxAgeDays: 30 },
      hooks,
      () => NOW
    )

    await backfill.tick(() => Promise.resolve(extractor))
    await backfill.tick(() => Promise.resolve(extractor))
    await backfill.tick(() => Promise.resolve(extractor))

    expect(hooks.failures).toEqual([
      [newest, "model_output_rejected", 1],
      [newest, "model_output_rejected", 2],
    ])
    expect(calls[0]).toBe(newest)
    expect(calls[1]).not.toBe(newest)
    expect(calls[2]).toBe(newest)
  })

  it("stops before the next document when its signal aborts, and does not count the abort as a failure", async () => {
    const { db, ids } = await fourDocs()
    const controller = new AbortController()
    const calls: string[] = []
    const hooks = noopHooks()
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 4, maxAgeDays: 30 },
      hooks,
      () => NOW
    )

    const tick = await backfill.tick(
      () =>
        Promise.resolve({
          extractDocument: (docId: string) => {
            calls.push(docId)
            controller.abort()
            return Promise.reject(new DOMException("aborted", "AbortError"))
          },
        }),
      controller.signal
    )

    expect(calls).toEqual([ids[0]])
    expect(tick).toEqual({ attempted: 0, extracted: 0, failed: 0 })
    expect(hooks.failures).toEqual([])
  })

  it("never holds an Ask behind it: a foreground job runs between two backfill model calls", async () => {
    const { db, property } = await ledgerFixture()
    addDocs(db, [
      testDoc("one", {
        entityId: property.id,
        body: INVOICE,
        mime: "application/pdf",
        occurredAt: day(1),
      }),
      testDoc("two", {
        entityId: property.id,
        body: INVOICE,
        mime: "application/pdf",
        occurredAt: day(2),
      }),
    ])
    const order: string[] = []
    let calls = 0
    let releaseFirst: () => void = () => undefined
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStarted: () => void = () => undefined
    const firstRunning = new Promise<void>((resolve) => {
      firstStarted = resolve
    })
    const reply: InferenceResult = {
      text: JSON.stringify({ nothing_found: true, items: [] }),
      estimatedPromptTokens: 1,
      reportedPromptTokens: 1_000_000,
      truncationSuspected: false,
      finishReason: "stop",
    }
    const client: ModelClient = {
      complete: async () => {
        calls += 1
        order.push(`model:${calls}`)
        if (calls === 1) {
          firstStarted()
          await firstHeld
        }
        return reply
      },
    }
    const queue = createInferenceQueue(client)
    const extractor = createExtractor({
      db,
      model: queuedModelClient(queue),
      config: { model: "stub-model", classifyDocumentType: false },
      now: () => NOW,
    })
    const backfill = createExtractionBackfill(
      db,
      { enabled: true, perTick: 2, maxAgeDays: 30 },
      noopHooks(),
      () => NOW
    )

    const ticking = backfill.tick(() => Promise.resolve(extractor))
    await firstRunning
    const ask = queue.run("foreground", () => {
      order.push("ask")
      return Promise.resolve("answered")
    })
    releaseFirst()

    expect(await ask).toBe("answered")
    const tick = await ticking
    expect(tick.extracted).toBe(2)
    expect(order).toEqual(["model:1", "ask", "model:2"])
  })

  describe("recent documents, with the setting off", () => {
    const OFF = { ...DEFAULT_BACKFILL_CONFIG, perTick: 2 }
    /** Documents came in when the test ran; the clock of a tick says how long ago that was. */
    const later = (days: number) => () =>
      new Date(Date.now() + days * 86_400_000)
    const away = (): Promise<ExtractionResult> =>
      Promise.reject(
        new InferenceError("unreachable", null, "model server unreachable")
      )

    it.each([
      { days: 29, read: 1 },
      { days: 31, read: 0 },
    ])(
      "reads one that came in $days days ago and was never read: $read",
      async ({ days, read }) => {
        const { db, property } = await ledgerFixture()
        // What counts is when it came in, not the day it is dated.
        addDocs(db, [
          testDoc("a", { entityId: property.id, occurredAt: "2019-02-03" }),
        ])
        const { extractor } = recordingExtractor(db, new Map())
        const tick = await createExtractionBackfill(
          db,
          OFF,
          noopHooks(),
          later(days)
        ).tick(() => Promise.resolve(extractor))
        expect(tick.extracted).toBe(read)
      }
    )

    it("has one the first word search passed over looked through again, once, while it is dated within 30 days", async () => {
      const { db, property } = await ledgerFixture()
      const dated = (days: number): string =>
        new Date(Date.now() - days * 86_400_000).toISOString()
      const [recent = "", old = "", seen = ""] = addDocs(db, [
        testDoc("recent", { entityId: property.id, occurredAt: dated(3) }),
        testDoc("old", { entityId: property.id, occurredAt: dated(40) }),
        testDoc("seen", { entityId: property.id, occurredAt: dated(2) }),
      ])
      for (const docId of [recent, old, seen])
        await insertExtraction(db, {
          docId,
          schema: EXTRACTION_SCHEMA,
          status: "processed_empty",
          model: docId === seen ? WORD_SEARCH : FIRST_WORD_SEARCH,
          createdAt: NOW.toISOString(),
        })
      const { extractor, calls } = recordingExtractor(db, new Map())
      const backfill = createExtractionBackfill(db, OFF, noopHooks(), later(0))
      await backfill.tick(() => Promise.resolve(extractor))
      await backfill.tick(() => Promise.resolve(extractor))
      expect(calls).toEqual([recent])
    })

    it("leaves the older version of a changed file alone", async () => {
      const { db, property } = await ledgerFixture()
      const version = (id: string) =>
        testDoc(id, {
          entityId: property.id,
          source: "drive",
          sourceRef: "file-1",
          mime: "text/plain",
        })
      const documents = [version("first"), version("second")]
      const [, second = ""] = addDocs(db, documents)
      ingestBatch(db, {
        connector: "drive",
        stream: "files",
        documents: [],
        heads: [{ source: "drive", sourceRef: "file-1", sha256: second }],
        nextCursor: "c1",
      })
      expect(
        findBackfillCandidates(db, { recent: new Date(0), limit: 5 })
      ).toEqual([second])
    })

    it("tries one document a tick while the model is away, and reads them all at the usual pace once it is back", async () => {
      const { db, ids } = await fourDocs()
      const failing = new Map(ids.map((id) => [id, away]))
      const { extractor, calls } = recordingExtractor(db, failing)
      const hooks = noopHooks()
      const backfill = createExtractionBackfill(db, OFF, hooks, later(0))
      const run = () => backfill.tick(() => Promise.resolve(extractor))

      // Four hours of ticks.
      for (let tick = 0; tick < 48; tick += 1)
        await expect(run()).rejects.toThrow("model server unreachable")
      expect(calls).toHaveLength(48)
      expect(hooks.failures).toEqual([])

      failing.clear()
      expect(await run()).toEqual({ attempted: 2, extracted: 2, failed: 0 })
      expect(await run()).toEqual({ attempted: 2, extracted: 2, failed: 0 })
      expect(extractedDocs(db)).toEqual([...ids].sort())
    })

    it("takes a model that is loading for one that is away", async () => {
      const { db, ids } = await fourDocs()
      const { extractor } = recordingExtractor(
        db,
        new Map([
          [
            ids[0],
            () => Promise.reject(new InferenceError("http", 503, "loading")),
          ],
        ])
      )
      const hooks = noopHooks()
      await expect(
        createExtractionBackfill(db, OFF, hooks, later(0)).tick(() =>
          Promise.resolve(extractor)
        )
      ).rejects.toThrow("loading")
      expect(hooks.failures).toEqual([])
    })

    it("does not let a document that brings the model down hold up the others", async () => {
      const { db, ids } = await fourDocs()
      const [poison, second, third, fourth] = ids
      const { extractor, calls } = recordingExtractor(
        db,
        new Map([[poison, away]])
      )
      const hooks = noopHooks()
      const backfill = createExtractionBackfill(db, OFF, hooks, later(0))
      const run = () => backfill.tick(() => Promise.resolve(extractor))

      await expect(run()).rejects.toThrow("model server unreachable")
      // It goes last now, and since the model answered for the one before, it counts against it.
      expect(await run()).toEqual({ attempted: 2, extracted: 1, failed: 1 })
      expect(hooks.failures).toEqual([[poison, "model server unreachable", 1]])
      expect(await run()).toEqual({ attempted: 2, extracted: 2, failed: 0 })
      expect(calls).toEqual([poison, second, poison, third, fourth])
    })
  })
})
