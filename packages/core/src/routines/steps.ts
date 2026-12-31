import type { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { GateRequestError, GateUnavailableError } from "@eido/gate"
import { ACCESS_AREAS, fillBlanks, validateRoutineWhy } from "@eido/schemas"
import type {
  BlankFacts,
  GateProposeResult,
  GateRoutineProposeRequest,
  GateRoutineStep,
  RoutineWhy,
} from "@eido/schemas"
import { sourcesOf } from "../access/areas"
import { breathe, itemWithoutSecrets, withoutSecrets } from "../access/text"
import { ask } from "../ask/ask"
import { queueWith } from "../ask/queue"
import type { AskAccess, SourceView } from "../ask/types"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { prepareSearch } from "../index/search"
import { abortable } from "../inference/abortable"
import {
  InferenceError,
  UnsupportedModelServerError,
} from "../inference/errors"
import type { InferenceQueue } from "../inference/queue"
import { DEFAULT_CHARS_PER_TOKEN } from "../inference/budget"
import { stillKnown } from "../memory/known"
import { repeatedIn } from "../memory/repeats"
import type { KnownMemories } from "../memory/types"
import { proposeIntents } from "../propose/propose"
import type { ProposalRequest, ProposalResult } from "../propose/propose"
import type { StepResult } from "./store"
import type { RoutineModel, WriteTargets } from "./types"

// What one step of a routine does with the model on the Mac (ADR 0028). `ask` only searches and
// answers: it is given nothing that could change anything. `write` ends in the gate, which makes
// what the model wrote wait for the owner.

/** The answer schema's limit. */
const ANSWER_CHARS = 8_000
const MAX_DOCUMENTS = 50
/** What the answer step is told to say, and what code says, when the material holds no answer. */
const NOTHING_FOUND = /^no match found\b/i

/** A step that did not go through, though it may the next time. `gate`: it waits for the gate. */
export class StepWaits extends Error {
  override readonly name = "StepWaits"
  readonly why: RoutineWhy
  readonly gate: boolean
  constructor(why: RoutineWhy, gate = false, options?: ErrorOptions) {
    super(`the step waits: ${why}`, options)
    this.why = why
    this.gate = gate
  }
}

/** A step that will not go through, for a reason that another try of the model does not change. */
export class StepRefused extends Error {
  override readonly name = "StepRefused"
  readonly why: RoutineWhy
  constructor(why: RoutineWhy) {
    super(`the step is refused: ${why}`)
    this.why = why
  }
}

const notRun = (why: RoutineWhy): StepResult => ({ outcome: "not_run", why })

/** Behind what the owner asks for themselves, and before work nobody waits for. */
function behindOwner(queue: InferenceQueue): InferenceQueue {
  return {
    run: (_lane, job, options) => queue.run("assistant", job, options),
    runBatched: (items, plan, job, options) =>
      queue.runBatched(items, plan, job, options),
    get pending() {
      return queue.pending
    },
  }
}

export interface ModelStepDeps {
  db: DatabaseSync
  /** Absent when no model is configured. */
  model?: () => Promise<RoutineModel>
  targets: WriteTargets
  /** The passwords that a document gives away, with the rest of the thread it is in. */
  passwordsOf: (sha256: string) => readonly string[]
  /** What the owner told eido about how they like things, read as each prompt is built. */
  memories?: () => KnownMemories
  now: () => Date
  /** The owner's, for what a date or a time in a question or a request means. */
  timezone: string
  /** False for a try: nothing is written. */
  store: boolean
}

/** What the step is about: the dates its blanks stand for, and the document that started the run. */
export interface StepSubject {
  facts: BlankFacts
  document?: string
}

/** `work` with the model on the Mac. One that does not answer may do so in a minute. */
async function withModel(
  deps: ModelStepDeps,
  signal: AbortSignal,
  work: (model: RoutineModel) => Promise<StepResult>
): Promise<StepResult> {
  if (deps.model === undefined) return notRun("model")
  let model: RoutineModel
  try {
    model = await deps.model()
  } catch {
    throw new StepWaits("model")
  }
  try {
    const queue = behindOwner(abortable(model.queue, signal))
    return await work({ ...model, queue })
  } catch (error) {
    if (
      error instanceof InferenceError ||
      error instanceof UnsupportedModelServerError
    )
      throw new StepWaits("model")
    throw error
  }
}

/** `queue` for a step whose own words say a memory: every request of it stays on this Mac. */
function queueFor(
  queue: InferenceQueue,
  { memories }: ModelStepDeps,
  words: string
): InferenceQueue {
  return memories !== undefined &&
    repeatedIn(memories().memories)(words).length > 0
    ? queueWith(queue, { onMac: true })
    : queue
}

/** What a question may draw on, and the passwords that what was found gives away. */
interface Material {
  access: AskAccess
  passwords: () => readonly string[]
  /** Whether the document the step is about was gone, or a newer one was in its place. */
  gone: () => boolean
}

/**
 * Everything the owner has, without the passwords and sign-in codes in it. The document the step is
 * about comes first, whatever the search finds.
 */
function withoutPasswords(
  { db, passwordsOf }: Pick<ModelStepDeps, "db" | "passwordsOf">,
  about: string | undefined
): Material {
  const stored = db.prepare(
    `SELECT t.title, t.body FROM documents d JOIN document_text t ON t.sha256 = d.sha256
     WHERE d.sha256 = ? AND ${LIVE_DOCUMENT_PREDICATE}`
  )
  const passwords = new Set<string>()
  let given: readonly string[] = []
  let gone = false
  /** One document with nothing in it that it, or any other that was found, gives away. */
  function viewOf(sha256: string): SourceView {
    const row = stored.get(sha256)
    const kept = {
      title: String(row?.["title"] ?? ""),
      text: String(row?.["body"] ?? ""),
    }
    const shown = itemWithoutSecrets(kept, undefined, { given })
    return {
      item: (whole) =>
        whole.title === kept.title && whole.text === kept.text
          ? shown
          : itemWithoutSecrets(whole, undefined, { given }),
      person: (who) => who,
      when: true,
    }
  }
  const access: AskAccess = {
    sources: ACCESS_AREAS.flatMap(sourcesOf),
    ...(about === undefined ? {} : { about }),
    async search({ terms, after, before }, enough) {
      const found = prepareSearch(db, {
        text: terms.join(" "),
        ...(after === undefined ? {} : { after }),
        ...(before === undefined ? {} : { before }),
      })
      gone = about !== undefined && stored.get(about) === undefined
      const first =
        about === undefined || gone ? [] : [{ sha256: about, score: 0 }]
      const hits = [
        ...first,
        ...found.ranked(enough).filter(({ sha256 }) => sha256 !== about),
      ].slice(0, enough)
      for (const { sha256 } of hits) {
        await breathe()
        for (const word of passwordsOf(sha256)) passwords.add(word)
      }
      given = [...passwords]
      const views = new Map<string, SourceView>()
      for (const { sha256 } of hits) {
        await breathe()
        views.set(sha256, viewOf(sha256))
      }
      return { hits, views, spelled: found.terms }
    },
  }
  return { access, passwords: () => given, gone: () => gone }
}

/** The answer with its citations numbered in the order of the documents it names. */
function numbered(answer: string, tags: readonly string[]): string {
  return answer.replace(/\[(M\d+)\]/g, (whole, tag: string) => {
    const place = tags.indexOf(tag)
    return place < 0 ? whole : `[M${String(place + 1)}]`
  })
}

/** Answers a question from the owner's material. It can change nothing. */
export function runAsk(
  step: Extract<GateRoutineStep, { do: "ask" }>,
  { facts, document }: StepSubject,
  deps: ModelStepDeps,
  signal: AbortSignal
): Promise<StepResult> {
  return withModel(deps, signal, async ({ queue, budgetTokens }) => {
    const { access, passwords, gone } = withoutPasswords(deps, document)
    const question = fillBlanks(step.question, facts)
    const { memories } = deps
    const used: KnownMemories["memories"][number][] = []
    const answered = (remembering: boolean) =>
      ask(question, {
        db: deps.db,
        queue: queueFor(queue, deps, question),
        budgetTokens,
        now: deps.now,
        timezone: deps.timezone,
        signal,
        access,
        store: deps.store,
        ...(memories === undefined || !remembering
          ? {}
          : {
              memory: {
                known: memories,
                onUsed: (more) => used.push(...more),
                routine: true,
              },
            }),
      })
    let result = await answered(true)
    // One was deleted or changed while the model wrote. Without any, none can go again.
    if (memories !== undefined && !stillKnown(used, memories())) {
      used.length = 0
      result = await answered(false)
    }
    // An answer about another document would read as one about this.
    if (result.status === "refused" || gone()) return notRun("failed")
    const answer = withoutSecrets(
      numbered(
        result.answer,
        result.citations.map(({ tag }) => tag)
      ),
      { given: passwords() }
    )
      .slice(0, ANSWER_CHARS)
      .trim()
    if (
      result.status === "no_match" ||
      answer === "" ||
      (NOTHING_FOUND.test(answer) && result.citations.length === 0)
    )
      return { outcome: "nothing" }
    const documentIds = result.citations
      .map(({ documentId }) => documentId)
      .slice(0, MAX_DOCUMENTS)
    return {
      outcome: "done",
      answer,
      ...(documentIds.length === 0 ? {} : { documentIds }),
      ...(used.length === 0 ? {} : { memories: used }),
    }
  })
}

const NOT_WRITTEN: Readonly<
  Record<Exclude<ProposalResult["status"], "proposed" | "empty">, RoutineWhy>
> = {
  rejected: "failed",
  refused: "failed",
  rate_limited: "limit",
  needs_connector: "account",
  needs_choice: "failed",
}

/** The first of the lists there were, when the request does not say which. The owner sees it on the card. */
function firstOf({
  choice,
}: ProposalResult): Partial<ProposalRequest> | undefined {
  const value = choice?.options[0]?.value
  if (value === undefined) return undefined
  switch (choice?.target) {
    case "apple_calendar":
      return { appleCalendar: value }
    case "apple_reminder_list":
      return { appleReminderList: value }
    case "things_list":
      return { thingsList: value }
    case undefined:
      return undefined
  }
}

/** Where the change goes that the model wrote. */
type WriteGate = (
  change: Pick<
    GateRoutineProposeRequest,
    "intent" | "sources" | "injection" | "sensitivity"
  >
) => Promise<GateProposeResult>

/** Has the model write one change from the owner's request and hands it to `gate`. */
export function runWrite(
  step: Extract<GateRoutineStep, { do: "write" }>,
  { facts, document }: StepSubject,
  gate: WriteGate,
  deps: ModelStepDeps,
  signal: AbortSignal
): Promise<StepResult> {
  return withModel(deps, signal, async ({ queue, budgetTokens }) => {
    const { apple, emailConnectors, things } = deps.targets
    const request: ProposalRequest = {
      id: `routine-${randomUUID()}`,
      text: fillBlanks(step.request, facts),
      ...(document === undefined ? {} : { seed: document }),
    }
    const write = (picked: Partial<ProposalRequest> = {}) =>
      proposeIntents(
        { ...request, ...picked },
        {
          db: deps.db,
          queue: queueFor(queue, deps, request.text),
          gate: {
            propose: async (proposal) => {
              signal.throwIfAborted()
              const { intent, sources, injection, sensitivity } = proposal
              try {
                return await gate({
                  intent: { ...intent },
                  ...(sources === undefined ? {} : { sources }),
                  ...(injection === undefined ? {} : { injection }),
                  ...(sensitivity === undefined ? {} : { sensitivity }),
                })
              } catch (error) {
                throw gateError(error)
              }
            },
          },
          // The gate counts the runs of a day.
          limiter: { tryAcquire: () => true },
          config: {
            budgetTokens,
            maxIntentsPerRequest: 1,
            charsPerToken: DEFAULT_CHARS_PER_TOKEN,
          },
          store: deps.store,
          now: deps.now,
          timezone: deps.timezone,
          // The wishes alone shape it, as for what the owner asks to have written.
          ...(deps.memories === undefined
            ? {}
            : { memory: { known: deps.memories } }),
          ...(apple === undefined ? {} : { apple }),
          ...(emailConnectors === undefined ? {} : { emailConnectors }),
          ...(things === undefined ? {} : { things }),
        }
      )
    try {
      let result = await write()
      const picked = firstOf(result)
      if (picked !== undefined) result = await write(picked)
      if (result.status === "empty") return { outcome: "nothing" }
      if (result.status !== "proposed")
        return notRun(NOT_WRITTEN[result.status])
      return { outcome: "proposed" }
    } catch (error) {
      if (error instanceof StepRefused) return notRun(error.why)
      throw error
    }
  })
}

/** Whether the gate cannot answer now, such as while it is locked. */
export const isDown = (error: unknown): boolean =>
  error instanceof GateUnavailableError ||
  (error instanceof GateRequestError && error.status === 503)

/**
 * What an error of the gate means for the step: a refusal with its reason, a wait, or itself. A step
 * where something went wrong in the gate is asked for again, and is still proposed once: the gate
 * knows it by its run.
 */
function gateError(error: unknown): unknown {
  if (isDown(error)) return new StepWaits("connection", true)
  if (!(error instanceof GateRequestError)) return error
  const why = validateRoutineWhy(error.code)
  if (why.ok) return new StepRefused(why.value)
  return error.status >= 500
    ? new StepWaits("failed", false, { cause: error })
    : error
}

/** Why a step did not go through, in the words the owner is told. */
export function whyOf(raw: unknown): RoutineWhy {
  const error = gateError(raw)
  return error instanceof StepRefused || error instanceof StepWaits
    ? error.why
    : "failed"
}

/**
 * What became of a change in the owner's own words, which the gate fills in itself. It refuses what
 * the rules forbid before it stores anything, so one it holds was proposed, also when it was turned
 * down or replaced before core heard of it. What became of it since is the gate's to say.
 */
export async function runChange(
  propose: () => Promise<GateProposeResult>
): Promise<StepResult> {
  try {
    await propose()
    return { outcome: "proposed" }
  } catch (raw) {
    const error = gateError(raw)
    if (error instanceof StepRefused) return notRun(error.why)
    if (error instanceof GateRequestError) return notRun("failed")
    throw error
  }
}
