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
  /** The queue that answers on this Mac whatever routes are signed. */
  queue: InferenceQueue
  modelId: string
  contextTokens: number
  /** The owner's name, for the greeting and voice of a draft. */
  ownerName: string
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

type Generated = { ok: true; made: Made } | { ok: false; reason: FailureReason }

/** What one thread is prepared from, and how its prompt is built and its answer checked. */
interface Material {
  /** Every document it is written from: a purge of one removes what was made. */
  sources: readonly string[]
  build: (options: ReplyPromptOptions) => ReplyPrompt
  check: (text: string, prompt: ReplyPrompt) => Checked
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
    if (checked.ok) return checked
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
  ids: { key: string; fingerprint: string },
  signal: AbortSignal
): Promise<FailureReason | undefined> {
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
  await writePreparation(
    deps.db,
    ref,
    { ...generated.made, ...ids },
    material.sources
  )
  return undefined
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
  for (const task of tasksOf(deps, owed, waiting, now())) {
    if (run.prepared + run.failed >= MAX_THREADS_PER_RUN) break
    // Reading a thread is synchronous: let the API answer in between.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (signal.aborted) break
    const { fingerprint, material } = task.job()
    const ids = { key: preparationKey(fingerprint, deps.modelId), fingerprint }
    const { stored, brief, failure } = readPreparation(db, task.ref)
    if ((stored ?? brief)?.key === ids.key) continue
    if (
      failure?.key === ids.key &&
      (failure.retryAt === null || failure.retryAt > now().toISOString())
    )
      continue
    const reason =
      material === undefined
        ? "no_reply_address"
        : await prepareThread(deps, task.ref, material(), ids, signal)
    if (reason === undefined) run.prepared += 1
    else {
      await writeFailure(db, task.ref, { ...ids, reason }, now())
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
