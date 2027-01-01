import type { DatabaseSync } from "node:sqlite"
import type { CoreApiReplyPreparation } from "@eido/schemas"
import { sentPassPending } from "../connectors/mail/sent"
import { readLatestDigest } from "../digest/cache"
import {
  InferenceError,
  MaterialMarkerError,
  PromptTooLargeError,
} from "../inference/errors"
import type { InferenceQueue } from "../inference/queue"
import type { InferenceResult } from "../inference/types"
import { NO_MEMORIES, memoryBlock, memoryBudget } from "../memory/prompt"
import type { MemoryBlock } from "../memory/prompt"
import { stillKnown } from "../memory/known"
import { wishesOf } from "../memory/wishes"
import type { KnownMemories } from "../memory/types"
import { TEXT_QUIET_MINUTES } from "../obligations/texts"
import { waitingConversations } from "../texts/waiting"
import type { WaitingConversation } from "../texts/waiting"
import { briefFingerprint, buildBriefPrompt, checkBrief } from "./brief"
import { checkReply } from "./check"
import type { ReplyCheck } from "./check"
import {
  conversationKey,
  conversationTexts,
  isConversation,
  textFingerprint,
  textTarget,
} from "./conversation"
import { buildReplyPrompt } from "./prompt"
import type {
  ReplyPrompt,
  ReplyPromptInput,
  ReplyPromptOptions,
} from "./prompt"
import { findRelated, rareWords } from "./related"
import type { RelatedItem } from "./related"
import {
  dropStalePreparations,
  preparationKey,
  prunePreparations,
  readPreparation,
  writeFailure,
  writePreparation,
} from "./store"
import type { FailureReason, StoredBrief, StoredPreparation } from "./store"
import { styleSamples } from "./style"
import {
  owedThreads,
  replyFingerprint,
  replyTarget,
  threadFingerprint,
  threadMails,
} from "./thread"
import type { OwedThread, ThreadMail } from "./thread"
import { buildTextPrompt } from "./text-prompt"

// Prepares a reply for each mail thread (#1417) and text conversation (#1420) with an open owed
// reply, with the local model and on the
// background lane. A conversation that waits without one gets a brief instead (brief.ts). Nothing here reaches the gate: a draft leaves core only when the owner picks one.

/** Threads tried in one run. The rest wait for the next run, so one batch of mail is a bounded job. */
export const MAX_THREADS_PER_RUN = 10
const MAX_BUDGET_TOKENS = 3000
/** One call, and one more when the first was cut short or refused. */
const MAX_CALLS = 2

export interface PrepareDeps {
  db: DatabaseSync
  /** The queue of the models on this Mac. */
  queue: InferenceQueue
  modelId: string
  contextTokens: number
  /** The owner's name, for the greeting and voice of a draft. */
  ownerName: string
  /** What the owner told eido about how they like things, read for each thread. */
  memories?: () => KnownMemories
  /** The owner's IANA zone, for the times in a text conversation. */
  timezone: string
  /** Patterns for senders whose texts never wait, as for the owed replies. */
  excludeSenders?: readonly string[]
  /** The owner's signature, which is cut from the mails their way of writing is shown by. */
  ownerSignature?: string
  now?: () => Date
}

export interface PrepareRun {
  prepared: number
  failed: number
}

/** What is stored of an answer; the caller adds what it was made for. */
type Made =
  | Omit<StoredPreparation, "fingerprint" | "key">
  | Omit<StoredBrief, "fingerprint" | "key">

type Checked = { ok: true; made: Made } | { ok: false; failures: string[] }

type Generated = {
  /** The memories the attempt stands for: another set makes the thread due again. */
  given: MemoryBlock["used"]
} & (
  | {
      ok: true
      made: Made
      /** The memories the reply was written with. */
      memories: MemoryBlock["used"]
    }
  | { ok: false; reason: FailureReason }
)

/** What one thread is prepared from, and how its prompt is built and its answer checked. */
interface Material {
  /** Every document it is written from: a purge of one removes what was made. */
  sources: readonly string[]
  build: (options: ReplyPromptOptions) => ReplyPrompt
  check: (text: string, prompt: ReplyPrompt) => Checked
}

const budgetFor = (deps: PrepareDeps): number =>
  Math.min(MAX_BUDGET_TOKENS, Math.floor(deps.contextTokens / 2))

/** The wishes a reply is written with. What else is remembered never gets near one. */
const knownTo = (deps: PrepareDeps): KnownMemories =>
  wishesOf(deps.memories?.() ?? { memories: [] })

const memoriesFor = (deps: PrepareDeps): MemoryBlock =>
  memoryBlock(knownTo(deps), memoryBudget(budgetFor(deps)))

/**
 * At most two model calls. A cut reply is asked for shorter, a cut prompt sent smaller, without the
 * memories. With `without` there are none from the start.
 */
async function generate(
  deps: PrepareDeps,
  material: Material,
  signal: AbortSignal,
  without = false
): Promise<Generated> {
  let budgetTokens = budgetFor(deps)
  let given = NO_MEMORIES
  let short = false
  let refused: readonly string[] = []
  let reason: FailureReason = "cut_short"
  for (let call = 0; call < MAX_CALLS; call++) {
    let written: { prompt: ReplyPrompt; result: InferenceResult } | undefined
    let memories = NO_MEMORIES
    try {
      written = await deps.queue.run(
        "background",
        async (client) => {
          // Read when the prompt is built and not before the wait, so a deleted one is not in it.
          if (!without) given = memories = memoriesFor(deps)
          const prompt = material.build({
            budgetTokens,
            short,
            refused,
            memories,
          })
          return {
            prompt,
            result: await client.complete(prompt.request, { signal }),
          }
        },
        { signal }
      )
    } catch (error) {
      if (!(error instanceof PromptTooLargeError)) throw error
    }
    if (written === undefined || written.result.truncationSuspected) {
      budgetTokens = Math.floor(budgetTokens / 2)
      without = true
      reason = "cut_short"
      continue
    }
    const { prompt, result } = written
    if (result.finishReason === "length") {
      short = true
      reason = "cut_short"
      continue
    }
    const checked = material.check(result.text, prompt)
    if (checked.ok)
      return {
        ok: true,
        made: checked.made,
        memories: memories.used,
        given: given.used,
      }
    refused = checked.failures
    reason = "refused_by_checks"
  }
  return { ok: false, reason, given: given.used }
}

/** The lines of the thread's stored digest, when it covers exactly this text. */
function currentDigest(
  db: DatabaseSync,
  ref: string,
  mails: readonly ThreadMail[]
): ReplyPromptInput["digest"] {
  const digest = readLatestDigest(db, "thread", ref)
  if (
    digest === undefined ||
    digest.lines.length === 0 ||
    digest.fingerprint !== threadFingerprint(mails)
  )
    return undefined
  return digest.lines.map(({ text, cites }) => ({
    text,
    messageIds: cites.flatMap((cite) =>
      "messageId" in cite ? [cite.messageId] : []
    ),
    reasons: cites.flatMap((cite) => cite.reasons),
  }))
}

/** A thread as it stands: its fingerprint, and its material unless nobody can be replied to. */
interface Job {
  fingerprint: string
  material?: () => Material
  /** It only says what a conversation is about, so no wish of the owner's shapes it. */
  plain?: true
}

/** A checked reply as it is stored, with what code decided: who it goes to and what is related. */
function preparationOf(
  deps: PrepareDeps,
  head: Pick<CoreApiReplyPreparation, "to" | "subject" | "copyOnly">,
  related: readonly RelatedItem[],
  checked: ReplyCheck,
  { injectionReasons }: ReplyPrompt
): Checked {
  if (!checked.ok) return checked
  const preparation: CoreApiReplyPreparation = {
    preparedAt: (deps.now?.() ?? new Date()).toISOString(),
    outOfDate: false,
    ...head,
    ...checked.reply,
    related: related.map((item) => ({
      documentId: item.documentId,
      source: item.source,
      title: item.title,
      date: item.date,
      reason: item.reason,
      detail: item.detail,
    })),
    injectionSuspected: injectionReasons.length > 0,
  }
  return { ok: true, made: { preparation, injectionReasons } }
}

const documentsOf = (
  own: readonly { sha256: string }[],
  related: readonly RelatedItem[]
): string[] => [
  ...own.map(({ sha256 }) => sha256),
  ...related.map(({ documentId }) => documentId),
]

function mailJob(deps: PrepareDeps, thread: OwedThread): Job {
  const { db, ownerName } = deps
  const mails = threadMails(db, thread.key)
  const target = replyTarget(mails, thread.anchorSha256)
  const fingerprint = replyFingerprint(mails, target)
  if (target === undefined) return { fingerprint }
  return {
    fingerprint,
    material: () => {
      const related = findRelated(db, thread.key, mails, target.to)
      const digest = currentDigest(db, thread.ref, mails)
      const style = styleSamples(db, target, mails, deps.ownerSignature ?? "")
      const input: ReplyPromptInput = {
        mails,
        related,
        target,
        ownerName,
        now: deps.now?.() ?? new Date(),
        timezone: deps.timezone,
        style,
        ...(digest === undefined ? {} : { digest }),
      }
      return {
        sources: [
          ...new Set([
            ...documentsOf(mails, related),
            ...style.map(({ sha256 }) => sha256),
          ]),
        ],
        build: (options) => buildReplyPrompt(input, options),
        check: (text, prompt) =>
          preparationOf(
            deps,
            { to: target.to, subject: target.subject },
            related,
            checkReply(text, prompt, mails, ownerName),
            prompt
          ),
      }
    },
  }
}

function conversationJob(deps: PrepareDeps, thread: OwedThread): Job {
  const { db, ownerName, timezone } = deps
  const texts = conversationTexts(db, thread.key)
  const target = textTarget(db, thread)
  return {
    fingerprint: textFingerprint(texts, target),
    material: () => {
      const asked = texts.find(({ sha256 }) => sha256 === target.sha256)
      const related = findRelated(
        db,
        thread.key,
        texts.map(({ guid, sender, body }) => ({
          sourceRef: guid,
          messageId: guid,
          title: "",
          from: sender ?? "",
          body,
        })),
        target.to,
        rareWords(db, asked?.body ?? "")
      )
      const input = { texts, related, target, ownerName, timezone }
      const head = {
        to: target.to,
        subject: null,
        ...(target.copyOnly === undefined ? {} : { copyOnly: target.copyOnly }),
      }
      const people = texts.map(({ sender }) => ({ from: sender ?? "", to: [] }))
      return {
        sources: documentsOf(texts, related),
        build: (options) => buildTextPrompt(input, options),
        check: (text, prompt) =>
          preparationOf(
            deps,
            head,
            related,
            checkReply(text, prompt, people, ownerName, "text"),
            prompt
          ),
      }
    },
  }
}

function briefJob(deps: PrepareDeps, waiting: WaitingConversation): Job {
  const texts = conversationTexts(deps.db, conversationKey(waiting))
  return {
    fingerprint: briefFingerprint(texts),
    plain: true,
    material: () => ({
      sources: documentsOf(texts, []),
      build: (options) => buildBriefPrompt(texts, deps, options),
      check: (text, { shown, injectionReasons }) => {
        const checked = checkBrief(text, shown)
        return checked.ok
          ? {
              ok: true,
              made: {
                brief: {
                  ...checked.reply,
                  injectionSuspected: injectionReasons.length > 0,
                },
              },
            }
          : checked
      },
    }),
  }
}

async function prepareThread(
  deps: PrepareDeps,
  ref: string,
  material: Material,
  fingerprint: string,
  plain: boolean,
  signal: AbortSignal
): Promise<{ reason?: FailureReason; given?: MemoryBlock["used"] }> {
  const store = ({
    made,
    memories,
    given,
  }: Extract<Generated, { ok: true }>): Promise<boolean> =>
    writePreparation(
      deps.db,
      ref,
      {
        ...made,
        fingerprint,
        key: preparationKey(fingerprint, deps.modelId, given),
      },
      material.sources,
      { used: memories, known: () => knownTo(deps) }
    )
  try {
    let generated = await generate(deps, material, signal, plain)
    if (
      generated.ok &&
      !(await store(generated)) &&
      !stillKnown(generated.memories, knownTo(deps))
    ) {
      // One was deleted or changed while the model wrote. Without any, none can go again.
      generated = await generate(deps, material, signal, true)
      if (generated.ok) await store(generated)
    }
    return generated.ok
      ? {}
      : { reason: generated.reason, given: generated.given }
  } catch (error) {
    // The model being away or core stopping says nothing about this thread.
    const own =
      error instanceof MaterialMarkerError ||
      (error instanceof InferenceError && error.kind !== "unreachable")
    if (signal.aborted || !own) throw error
    return { reason: "model_error" }
  }
}

/** One thread to look at, read only when its turn comes. */
interface Task {
  ref: string
  job: () => Job
}

/**
 * The threads to prepare: the open owed replies, most urgent and newest first, then the
 * conversations that wait without one. One that is going on now is left until it is quiet.
 */
function tasksOf(
  deps: PrepareDeps,
  owed: readonly OwedThread[],
  waiting: readonly WaitingConversation[],
  now: Date
): Task[] {
  // Until the sent mail is in, an answered mail thread still looks owed.
  const mailPending = sentPassPending(deps.db)
  const quietSince = now.getTime() - TEXT_QUIET_MINUTES * 60_000
  return [
    ...owed.flatMap((thread): Task[] =>
      isConversation(thread.key)
        ? [{ ref: thread.ref, job: () => conversationJob(deps, thread) }]
        : mailPending
          ? []
          : [{ ref: thread.ref, job: () => mailJob(deps, thread) }]
    ),
    ...waiting
      .filter(({ newestAt }) => Date.parse(newestAt) <= quietSince)
      .map((conversation): Task => ({
        ref: conversation.threadId,
        job: () => briefJob(deps, conversation),
      })),
  ]
}

/**
 * One pass over what waits for the owner. A thread whose preparation is current is skipped, and so is
 * one that failed and is not due again.
 */
export async function prepareReplies(
  deps: PrepareDeps,
  signal: AbortSignal
): Promise<PrepareRun> {
  const { db } = deps
  const run: PrepareRun = { prepared: 0, failed: 0 }
  const now = deps.now ?? (() => new Date())
  const owed = owedThreads(db, now())
  const owedRefs = new Set(owed.map(({ ref }) => ref))
  const waiting = waitingConversations(now(), {
    db,
    ownerName: deps.ownerName,
    excludeSenders: deps.excludeSenders ?? [],
  }).filter(({ threadId }) => !owedRefs.has(threadId))
  await prunePreparations(db, [
    ...owedRefs,
    ...waiting.map(({ threadId }) => threadId),
  ])
  if (deps.memories !== undefined)
    await dropStalePreparations(db, deps.memories())
  for (const task of tasksOf(deps, owed, waiting, now())) {
    if (run.prepared + run.failed >= MAX_THREADS_PER_RUN) break
    // Reading a thread is synchronous: let the API answer in between.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (signal.aborted) break
    const { fingerprint, material, plain = false } = task.job()
    const known = plain ? [] : memoriesFor(deps).used
    const key = preparationKey(fingerprint, deps.modelId, known)
    const { stored, brief, failure } = readPreparation(db, task.ref)
    if ((stored ?? brief)?.key === key) continue
    if (
      failure?.key === key &&
      (failure.retryAt === null || failure.retryAt > now().toISOString())
    )
      continue
    const { reason, given = known } =
      material === undefined
        ? ({ reason: "no_reply_address" } as const)
        : await prepareThread(
            deps,
            task.ref,
            material(),
            fingerprint,
            plain,
            signal
          )
    if (reason === undefined) run.prepared += 1
    else {
      await writeFailure(
        db,
        task.ref,
        {
          key: preparationKey(fingerprint, deps.modelId, given),
          fingerprint,
          reason,
        },
        now()
      )
      run.failed += 1
    }
  }
  return run
}

export interface ReplyPreparer {
  /** Starts a run, or, while one is going, asks for one more after it. */
  schedule: () => void
  /** Ends the current run and waits for it. */
  stop: () => Promise<void>
}

/** Runs `prepareReplies` one at a time. `deps` is read at the start of each run. */
export function createReplyPreparer(
  deps: () => Promise<PrepareDeps>,
  log: (event: string, fields: Record<string, string>) => void
): ReplyPreparer {
  const abort = new AbortController()
  let running: Promise<void> | undefined
  let again = false

  const once = async (): Promise<void> => {
    try {
      const { prepared, failed } = await prepareReplies(
        await deps(),
        abort.signal
      )
      if (prepared + failed > 0)
        log("replies_prepared", {
          prepared: String(prepared),
          failed: String(failed),
        })
    } catch (error) {
      if (abort.signal.aborted) return
      log("reply_preparation_failed", {
        reason: error instanceof Error ? error.message : "unknown error",
      })
    }
  }

  const loop = async (): Promise<void> => {
    do {
      again = false
      await once()
    } while (again && !abort.signal.aborted)
    running = undefined
  }

  return {
    schedule: () => {
      if (abort.signal.aborted) return
      if (running === undefined) running = loop()
      else again = true
    },
    stop: async () => {
      abort.abort()
      await running
    },
  }
}
