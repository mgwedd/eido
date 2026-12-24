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
import { checkReply } from "./check"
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
  preparationKey,
  prunePreparations,
  readPreparation,
  writeFailure,
  writePreparation,
} from "./store"
import type { FailureReason } from "./store"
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
  /** The owner's signature, which is cut from the mails their way of writing is shown by. */
  ownerSignature?: string
  now?: () => Date
}

export interface PrepareRun {
  prepared: number
  failed: number
}

type Generated =
  | { ok: true; reply: CheckedReply; prompt: ReplyPrompt }
  | { ok: false; reason: FailureReason }

/** What one preparation is written from, and how its prompt is built and its answer checked. */
interface Material {
  /** What code decided: who the reply goes to, and whether it can be sent at all. */
  head: Pick<CoreApiReplyPreparation, "to" | "subject" | "copyOnly">
  related: readonly RelatedItem[]
  /** The mails or texts it is written from. */
  sources: readonly string[]
  build: (options: ReplyPromptOptions) => ReplyPrompt
  check: (text: string, prompt: ReplyPrompt) => ReplyCheck
}

/** At most two model calls. A cut reply is asked for shorter, a cut prompt sent smaller. */
async function generate(
  deps: PrepareDeps,
  material: Material,
  signal: AbortSignal
): Promise<Generated> {
  let budgetTokens = Math.min(
    MAX_BUDGET_TOKENS,
    Math.floor(deps.contextTokens / 2)
  )
  let short = false
  let refused: readonly string[] = []
  let reason: FailureReason = "cut_short"
  for (let call = 0; call < MAX_CALLS; call++) {
    const prompt = material.build({ budgetTokens, short, refused })
    let result: InferenceResult | undefined
    try {
      result = await deps.queue.run(
        "background",
        (client) => client.complete(prompt.request, { signal }),
        { signal }
      )
    } catch (error) {
      if (!(error instanceof PromptTooLargeError)) throw error
    }
    if (result === undefined || result.truncationSuspected) {
      budgetTokens = Math.floor(budgetTokens / 2)
      reason = "cut_short"
      continue
    }
    if (result.finishReason === "length") {
      short = true
      reason = "cut_short"
      continue
    }
    const checked = material.check(result.text, prompt)
    if (checked.ok) return { ok: true, reply: checked.reply, prompt }
    refused = checked.failures
    reason = "refused_by_checks"
  }
  return { ok: false, reason }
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
      const style = styleSamples(db, target, mails, deps.ownerSignature ?? "")
      const input: ReplyPromptInput = {
        mails,
        related,
        target,
        ownerName,
        style,
        ...(digest === undefined ? {} : { digest }),
      }
      return {
        head: { to: target.to, subject: target.subject },
        related,
        sources: [...mails, ...style].map(({ sha256 }) => sha256),
        build: (options) => buildReplyPrompt(input, options),
        check: (text, prompt) => checkReply(text, prompt, mails, ownerName),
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
        check: (text, prompt) =>
          checkReply(
            text,
            prompt,
            texts.map(({ sender }) => ({ from: sender ?? "", to: [] })),
            ownerName,
            "text"
          ),
      }
    },
  }
}

async function prepareThread(
  deps: PrepareDeps,
  ref: string,
  material: Material,
  ids: { key: string; fingerprint: string },
  signal: AbortSignal
): Promise<FailureReason | undefined> {
  const { related } = material
  let generated: Generated
  try {
    generated = await generate(deps, material, signal)
  } catch (error) {
    // The model being away or core stopping says nothing about this thread.
    const own =
      error instanceof MaterialMarkerError ||
      (error instanceof InferenceError && error.kind !== "unreachable")
    if (signal.aborted || !own) throw error
    return "model_error"
  }
  if (!generated.ok) return generated.reason
  const { injectionReasons } = generated.prompt
  const preparation: CoreApiReplyPreparation = {
    preparedAt: (deps.now?.() ?? new Date()).toISOString(),
    outOfDate: false,
    ...material.head,
    ...generated.reply,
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
  await writePreparation(
    deps.db,
    ref,
    { preparation, injectionReasons, ...ids },
    [...material.sources, ...related.map((item) => item.documentId)]
  )
  return undefined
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
    const ids = { key: preparationKey(fingerprint, deps.modelId), fingerprint }
    const { stored, failure } = readPreparation(db, thread.ref)
    if (stored?.key === ids.key) continue
    if (
      failure?.key === ids.key &&
      (failure.retryAt === null || failure.retryAt > now().toISOString())
    )
      continue
    const reason =
      job.material === undefined
        ? "no_reply_address"
        : await prepareThread(deps, thread.ref, job.material(), ids, signal)
    if (reason === undefined) run.prepared += 1
    else {
      await writeFailure(db, thread.ref, { ...ids, reason }, now())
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
