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
import { stillKnown } from "../memory/told"
import type { KnownMemories } from "../memory/types"
import { TELLS_MEMORY, checkReply } from "./check"
import type { CheckedReply, ReplyCheck } from "./check"
import {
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
import type { FailureReason } from "./store"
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
// background lane. Nothing here reaches the gate: a draft leaves core only when the owner picks one.

/** Threads tried in one run. The rest wait for the next run, so one batch of mail is a bounded job. */
export const MAX_THREADS_PER_RUN = 10
const MAX_BUDGET_TOKENS = 3000
/** One call, and one more when the first was cut short or refused. */
const MAX_CALLS = 2

export interface PrepareDeps {
  db: DatabaseSync
  /** The queue that answers on this Mac whatever routes are signed. */
  queue: InferenceQueue
  modelId: string
  contextTokens: number
  /** The owner's name, for the greeting and voice of a draft. */
  ownerName: string
  /** What the owner told eido about how they like things, read for each thread. */
  memories?: () => KnownMemories
  now?: () => Date
}

export interface PrepareRun {
  prepared: number
  failed: number
}

type Generated = {
  /** The memories the attempt stands for: another set makes the thread due again. */
  given: MemoryBlock["used"]
} & (
  | {
      ok: true
      reply: CheckedReply
      prompt: ReplyPrompt
      /** The memories the reply was written with. */
      memories: MemoryBlock["used"]
    }
  | { ok: false; reason: FailureReason }
)

/** What one preparation is written from, and how its prompt is built and its answer checked. */
interface Material {
  /** What code decided: who the reply goes to, and whether it can be sent at all. */
  head: Pick<CoreApiReplyPreparation, "to" | "subject" | "copyOnly">
  related: readonly RelatedItem[]
  /** The mails or texts it is written from. */
  sources: readonly string[]
  build: (options: ReplyPromptOptions) => ReplyPrompt
  check: (
    text: string,
    prompt: ReplyPrompt,
    memories: MemoryBlock["used"]
  ) => ReplyCheck
}

const budgetFor = (deps: PrepareDeps): number =>
  Math.min(MAX_BUDGET_TOKENS, Math.floor(deps.contextTokens / 2))

const knownTo = (deps: PrepareDeps): KnownMemories =>
  deps.memories?.() ?? { memories: [] }

const memoriesFor = (deps: PrepareDeps): MemoryBlock =>
  memoryBlock(knownTo(deps), memoryBudget(budgetFor(deps)))

/**
 * Two model calls at most, and one more when the second gave a memory away. A cut reply is asked
 * for shorter, a cut prompt sent smaller. A smaller prompt goes without the memories, and so does
 * the call after one that gave a memory away: then there is none left to tell. With `without`
 * there are none from the start.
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
  let calls = MAX_CALLS
  for (let call = 0; call < calls; call++) {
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
    const checked = material.check(result.text, prompt, memories.used)
    if (checked.ok)
      return {
        ok: true,
        reply: checked.reply,
        prompt,
        memories: memories.used,
        given: given.used,
      }
    if (checked.failures.includes(TELLS_MEMORY)) {
      // Written without them it always gets a call. That happens once at most.
      without = true
      calls = call + 2
    }
    refused = checked.failures.filter((failure) => failure !== TELLS_MEMORY)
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
}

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
      const input: ReplyPromptInput = {
        mails,
        related,
        target,
        ownerName,
        ...(digest === undefined ? {} : { digest }),
      }
      return {
        head: { to: target.to, subject: target.subject },
        related,
        sources: mails.map((mail) => mail.sha256),
        build: (options) => buildReplyPrompt(input, options),
        check: (text, prompt, memories) =>
          checkReply(text, prompt, mails, ownerName, "mail", memories),
      }
    },
  }
}

function conversationJob(deps: PrepareDeps, thread: OwedThread): Job {
  const { db, ownerName } = deps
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
      const input = { texts, related, target, ownerName }
      return {
        head: {
          to: target.to,
          subject: null,
          ...(target.copyOnly === undefined
            ? {}
            : { copyOnly: target.copyOnly }),
        },
        related,
        sources: texts.map(({ sha256 }) => sha256),
        build: (options) => buildTextPrompt(input, options),
        check: (text, prompt, memories) =>
          checkReply(
            text,
            prompt,
            texts.map(({ sender }) => ({ from: sender ?? "", to: [] })),
            ownerName,
            "text",
            memories
          ),
      }
    },
  }
}

async function prepareThread(
  deps: PrepareDeps,
  ref: string,
  material: Material,
  fingerprint: string,
  signal: AbortSignal
): Promise<{ reason?: FailureReason; given?: MemoryBlock["used"] }> {
  const { related } = material
  const store = ({
    reply,
    prompt: { injectionReasons },
    memories,
    given,
  }: Extract<Generated, { ok: true }>): Promise<boolean> => {
    const preparation: CoreApiReplyPreparation = {
      preparedAt: (deps.now?.() ?? new Date()).toISOString(),
      outOfDate: false,
      ...material.head,
      ...reply,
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
    return writePreparation(
      deps.db,
      ref,
      {
        preparation,
        injectionReasons,
        fingerprint,
        key: preparationKey(fingerprint, deps.modelId, given),
      },
      [...material.sources, ...related.map((item) => item.documentId)],
      { used: memories, known: () => knownTo(deps) }
    )
  }
  try {
    let generated = await generate(deps, material, signal)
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

/**
 * One pass over the open owed replies, most urgent and newest first. A thread whose preparation is
 * current is skipped, and so is one that failed and is not due again.
 */
export async function prepareReplies(
  deps: PrepareDeps,
  signal: AbortSignal
): Promise<PrepareRun> {
  const { db } = deps
  const run: PrepareRun = { prepared: 0, failed: 0 }
  const now = deps.now ?? (() => new Date())
  const mailPending = sentPassPending(db)
  const threads = owedThreads(db, now())
  await prunePreparations(
    db,
    threads.map((thread) => thread.ref)
  )
  if (deps.memories !== undefined)
    await dropStalePreparations(db, deps.memories())
  for (const thread of threads) {
    if (run.prepared + run.failed >= MAX_THREADS_PER_RUN) break
    const conversation = isConversation(thread.key)
    // Until the sent mail is in, an answered mail thread still looks owed.
    if (mailPending && !conversation) continue
    // Reading a thread is synchronous: let the API answer in between.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (signal.aborted) break
    const job = conversation
      ? conversationJob(deps, thread)
      : mailJob(deps, thread)
    const { fingerprint } = job
    const known = memoriesFor(deps).used
    const key = preparationKey(fingerprint, deps.modelId, known)
    const { stored, failure } = readPreparation(db, thread.ref)
    if (stored?.key === key) continue
    if (
      failure?.key === key &&
      (failure.retryAt === null || failure.retryAt > now().toISOString())
    )
      continue
    const { reason, given = known } =
      job.material === undefined
        ? ({ reason: "no_reply_address" } as const)
        : await prepareThread(
            deps,
            thread.ref,
            job.material(),
            fingerprint,
            signal
          )
    if (reason === undefined) run.prepared += 1
    else {
      await writeFailure(
        db,
        thread.ref,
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
