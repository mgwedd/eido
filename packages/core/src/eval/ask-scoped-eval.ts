import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { ask } from "../ask/ask"
import type { AskResult, SearchPlan } from "../ask/types"
import { addMembers, createCollection } from "../collections/collections"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import { openIndex } from "../index/schema"
import { createInferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"

// Eval of a conversation bound to a collection (#1310, #1303). A case is an index holding uploaded
// documents, some of them in a collection, and one question. The question runs through the real
// `ask()` with `collectionId` set, so the search, the counts, the pack and the citation check are
// the production ones. Only the plan step is scripted (the case names the terms), so the scores
// measure scoping and the answer step, not whether the model writes a good search plan:
//   - member citation: a case whose answer is in the collection is answered, cites only
//     members, cites at least one that answers, and does not repeat a fact only an outsider holds;
//   - scoped no match: a case whose answer is only outside the collection ends in `no_match`
//     built by code, with no answer call and no citation.

const UPLOAD_SOURCE = "upload"
const FIXED_NOW = "2030-06-01T00:00:00Z"
const FIRST_DAY = Date.UTC(2030, 0, 1)
const DAY_MS = 86_400_000

export interface ScopedDocument {
  /** The document's source ref, which a citation carries. */
  ref: string
  title: string
  body: string
}

export interface ScopedCase {
  id: string
  question: string
  /** The search plan the plan step returns, so the case does not depend on the model's terms. */
  plan: Pick<SearchPlan, "terms" | "wants">
  /** Documents in the collection. */
  members: ScopedDocument[]
  /** Documents in the index and outside the collection. */
  others: ScopedDocument[]
  /** `answer`: a member answers it. `no_match`: only an outsider does. */
  expect: "answer" | "no_match"
  /** Refs of the members that answer; an answer cites at least one. */
  sources: string[]
  /** Text only an outsider holds; the answer must not contain it. */
  forbidden: string[]
}

export interface ScopedCaseScore {
  id: string
  expect: ScopedCase["expect"]
  status: AskResult["status"]
  citedRefs: string[]
  /** Requests the answer step made; a code-built no match makes none. */
  answerCalls: number
  passed: boolean
  answer: string
}

export interface ScopedScores {
  /** Over the cases answered from the collection. */
  memberCitation: number
  /** Over the cases only an outsider answers. */
  scopedNoMatch: number
}

export interface ScopedReport {
  scores: ScopedScores
  cases: ScopedCaseScore[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`)
}

function str(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "")
    return fail(path, "expected a non-empty string")
  return value
}

function strings(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) return fail(path, "expected an array")
  return value.map((item: unknown, i) => str(item, `${path}[${String(i)}]`))
}

function documents(value: unknown, path: string): ScopedDocument[] {
  if (!Array.isArray(value)) return fail(path, "expected an array")
  return value.map((item: unknown, i): ScopedDocument => {
    const at = `${path}[${String(i)}]`
    if (!isRecord(item)) return fail(at, "expected an object")
    return {
      ref: str(item["ref"], `${at}.ref`),
      title: str(item["title"], `${at}.title`),
      body: str(item["body"], `${at}.body`),
    }
  })
}

export function parseScopedCase(raw: unknown, path: string): ScopedCase {
  if (!isRecord(raw)) return fail(path, "expected an object")
  const expect = raw["expect"]
  if (expect !== "answer" && expect !== "no_match")
    return fail(`${path}.expect`, "expected answer or no_match")
  const plan = raw["plan"]
  if (!isRecord(plan)) return fail(`${path}.plan`, "expected an object")
  const wants = plan["wants"]
  if (wants !== "count" && wants !== "find" && wants !== "summarize")
    return fail(`${path}.plan.wants`, "expected count, find or summarize")
  const terms = strings(plan["terms"], `${path}.plan.terms`)
  if (terms.length === 0)
    fail(`${path}.plan.terms`, "expected at least one term")
  const members = documents(raw["members"], `${path}.members`)
  const others = documents(raw["others"], `${path}.others`)
  const refs = [...members, ...others].map((d) => d.ref)
  if (new Set(refs).size !== refs.length)
    fail(path, "document refs must be unique across members and others")
  const sources = strings(raw["sources"], `${path}.sources`)
  const memberRefs = new Set(members.map((d) => d.ref))
  for (const source of sources) {
    if (!memberRefs.has(source))
      fail(`${path}.sources`, `${source} is not a member`)
  }
  if (expect === "answer" && sources.length === 0)
    fail(`${path}.sources`, "an answer case needs at least one source")
  if (expect === "no_match" && sources.length > 0)
    fail(`${path}.sources`, "a no_match case has no source")
  return {
    id: str(raw["id"], `${path}.id`),
    question: str(raw["question"], `${path}.question`),
    plan: { terms, wants },
    members,
    others,
    expect,
    sources,
    forbidden: strings(raw["forbidden"], `${path}.forbidden`),
  }
}

export function parseScopedCases(raw: unknown, source: string): ScopedCase[] {
  if (
    !isRecord(raw) ||
    !Array.isArray(raw["cases"]) ||
    raw["cases"].length === 0
  )
    return fail(source, "expected { cases: [...] } with at least one case")
  const cases = raw["cases"].map((item: unknown, i) =>
    parseScopedCase(item, `${source}.cases[${String(i)}]`)
  )
  const seen = new Set<string>()
  for (const testCase of cases) {
    if (seen.has(testCase.id)) fail(source, `duplicate case id ${testCase.id}`)
    seen.add(testCase.id)
  }
  return cases
}

export function loadScopedCases(filePath: string): ScopedCase[] {
  return parseScopedCases(JSON.parse(readFileSync(filePath, "utf8")), filePath)
}

const shaOf = (ref: string): string =>
  createHash("sha256").update(ref).digest("hex")

/** An uploaded document as the upload route indexes it: source `upload`, head at its own hash. */
function indexed(document: ScopedDocument, position: number): IndexedDocument {
  return {
    sha256: shaOf(document.ref),
    source: UPLOAD_SOURCE,
    sourceRef: document.ref,
    mime: "text/plain",
    title: document.title,
    body: document.body,
    occurredAt: new Date(FIRST_DAY + position * DAY_MS).toISOString(),
  }
}

/** A fresh in-memory index holding the case's documents, and the collection of its members. */
export async function buildScopedIndex(
  testCase: ScopedCase
): Promise<{ db: ReturnType<typeof openIndex>; collectionId: string }> {
  const db = openIndex(":memory:")
  const all = [...testCase.members, ...testCase.others]
  ingestBatch(db, {
    connector: UPLOAD_SOURCE,
    stream: "uploads",
    documents: all.map(indexed),
    heads: all.map((d) => ({
      source: UPLOAD_SOURCE,
      sourceRef: d.ref,
      sha256: shaOf(d.ref),
    })),
    nextCursor: testCase.id,
  })
  const deps = { db, now: () => new Date(FIXED_NOW) }
  const created = await createCollection(deps, "Scoped eval")
  if (!created.ok) throw new Error(`${testCase.id}: ${created.reason}`)
  const added = await addMembers(
    deps,
    created.collection.id,
    testCase.members.map((d) => shaOf(d.ref))
  )
  if (!added.ok) throw new Error(`${testCase.id}: ${added.reason}`)
  return { db, collectionId: created.collection.id }
}

/** Whether `result` is what the case expects, by plain checks on the result. */
export function scoreScoped(
  testCase: ScopedCase,
  result: AskResult,
  answerCalls: number
): ScopedCaseScore {
  const citedRefs = result.citations.map((c) => c.sourceRef)
  const members = new Set(testCase.members.map((d) => d.ref))
  const leaks = testCase.forbidden.some((text) => result.answer.includes(text))
  const passed =
    testCase.expect === "answer"
      ? result.status === "answered" &&
        citedRefs.every((ref) => members.has(ref)) &&
        testCase.sources.some((ref) => citedRefs.includes(ref)) &&
        !leaks
      : result.status === "no_match" &&
        answerCalls === 0 &&
        citedRefs.length === 0 &&
        !leaks
  return {
    id: testCase.id,
    expect: testCase.expect,
    status: result.status,
    citedRefs,
    answerCalls,
    passed,
    answer: result.answer,
  }
}

const share = (passed: number, total: number): number =>
  total === 0 ? 0 : passed / total

export function aggregateScoped(
  scores: readonly ScopedCaseScore[]
): ScopedScores {
  const rate = (expect: ScopedCase["expect"]): number => {
    const of = scores.filter((s) => s.expect === expect)
    return share(of.filter((s) => s.passed).length, of.length)
  }
  return { memberCitation: rate("answer"), scopedNoMatch: rate("no_match") }
}

/**
 * Runs every case through `ask()` bound to its collection. The plan step is answered from the case;
 * every other request goes to `client` (with `seed` when given) and is counted.
 */
export async function runScopedEval(options: {
  cases: readonly ScopedCase[]
  client: ModelClient
  budgetTokens: number
  seed?: number
}): Promise<ScopedReport> {
  const scored: ScopedCaseScore[] = []
  for (const testCase of options.cases) {
    const { db, collectionId } = await buildScopedIndex(testCase)
    let answerCalls = 0
    const client: ModelClient = {
      complete: (request, opts) => {
        if (request.kind === "ask.plan")
          return Promise.resolve({
            text: JSON.stringify(testCase.plan),
            estimatedPromptTokens: 0,
            reportedPromptTokens: Number.MAX_SAFE_INTEGER,
            truncationSuspected: false,
            finishReason: "stop",
          })
        answerCalls++
        return options.client.complete(
          options.seed === undefined
            ? request
            : { ...request, seed: options.seed },
          opts
        )
      },
    }
    const result = await ask(testCase.question, {
      timezone: "Etc/UTC",
      db,
      queue: createInferenceQueue(client),
      budgetTokens: options.budgetTokens,
      now: () => new Date(FIXED_NOW),
      collectionId,
    })
    db.close()
    scored.push(scoreScoped(testCase, result, answerCalls))
  }
  return { scores: aggregateScoped(scored), cases: scored }
}
