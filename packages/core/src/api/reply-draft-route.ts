import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import type { IntentClient, ProposeResult } from "@eido/gate"
import type {
  CoreApiError,
  CoreApiMailLiveIntent,
  CoreApiReplyDraftRequest,
  CoreApiReplyDraftResponse,
  Intent,
} from "@eido/schemas"
import { GMAIL_CONNECTOR } from "../connectors/gmail/routes"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { CONNECTOR_NAME as PROTON_MANIFEST_NAME } from "../connectors/proton/manifest"
import { replyRecipients, storedAddresses } from "../connectors/reply-target"
import { assembleContext } from "../context/assemble"
import { writeQueueFor } from "../db/write-queue"
import { threadKeyOf, threadSubjectId } from "../digest/thread"
import { INJECTION_REASONS } from "../inference/fence"
import type { InferenceQueue } from "../inference/queue"
import type { PromptMemories } from "../memory/prompt"
import { hasGapMarker } from "../prepared/check"
import {
  chatOf,
  isConversation,
  openConversation,
  textTarget,
} from "../prepared/conversation"
import { readPreparation } from "../prepared/store"
import { owedThreads, replyTarget, threadMails } from "../prepared/thread"
import type { OwedThread, ReplyTarget } from "../prepared/thread"
import { emptyContextPack } from "../propose/empty-pack"
import { notedGate } from "../propose/noted"
import type { Note } from "../propose/noted"
import type { ProposalLimiter } from "../propose/limiter"
import { proposeIntents } from "../propose/propose"
import type { ProposalResult, ProposedIntent } from "../propose/propose"
import { draftStateIsLive, liveIntent, liveRow } from "./reply-draft-live"

// POST /replies/draft (#540): draft one reply for the thread of an open owed-reply obligation.
// The model is offered email.draft and nothing else, at most one intent is kept, and the intent
// goes to the gate pinned to the connector the thread came from. One live draft intent per
// thread: a repeat call returns the stored one, and concurrent calls for a thread run one at a
// time, so the second sees the first one's draft. A discarded draft (#549) no longer counts. The
// intent's id is stored before the intent is proposed (`notedGate`), so a repeat call also finds a
// draft whose answer was lost.
//
// With a `body` (#1417) the owner picked a prepared option: that text is proposed as it stands, to
// the sender the thread's headers name, and no model is asked. While the thread has a live draft it
// is refused: only the owner can withdraw that one, and returning it would pass off other text as the pick.
//
// With `send` as well (#1425) mail becomes one `email.reply` to its sender only, which always waits
// for the owner's passkey. The gate works out the recipients again from the message it names and
// refuses any other, so they are read here by the same rule, Reply-To before From.
//
// A text conversation (#1420) takes a picked text only. It becomes one `messages.send`, whose
// conversation, recipient and service come from the synced messages, and which always waits for the
// owner's passkey (ADR 0017, decision 8). A group is refused: its drafts are for copying. One that
// owes no reply is named by its `chat` in place of an obligation, and answered the same way.

export const REPLY_DRAFT_PATH = "/replies/draft"

/** The owner's words for the model: fixed, so no message text or header lands in the trusted part. */
export const REPLY_DRAFT_REQUEST_TEXT =
  "Draft one reply (email.draft) to the newest message in this thread from the other party. Address it to that message's sender, set inReplyToMessageId to that message's id, and keep the subject. Do not send anything."

/**
 * The gate's pinned connector name to put on the intent, by the document source of the thread's
 * anchor message. Mail from any other source has no draft writer. A `messages.send` carries no
 * connector: the gate has one Messages account.
 */
const DRAFT_CONNECTORS: Readonly<Record<string, string>> = {
  gmail: GMAIL_CONNECTOR,
  proton: PROTON_MANIFEST_NAME,
  [MESSAGES_CONNECTOR]: MESSAGES_CONNECTOR,
}

export interface ReplyDraftDeps {
  /** eido-data.db: obligations, the index the context pack is built from, and `reply_drafts`. */
  db: DatabaseSync
  /** The gate's intent API: `propose` stores the draft intent, `status` says whether a stored one is live. */
  gate: Pick<IntentClient, "propose" | "status">
  queue: () => Promise<InferenceQueue>
  limiter: ProposalLimiter
  /** Context budget for the draft's pack, in estimated tokens. Read per call: it can depend on the model. */
  budgetTokens: () => number
  charsPerToken: number
  /** What the owner told eido about how they like things, for the draft the model writes. */
  memory?: PromptMemories
  now?: () => Date
  /** The owner's IANA time zone. Read per call: the owner travels. */
  timezone: () => Promise<string>
}

export type ReplyDraftResult =
  | { ok: true; status: 200 | 201; body: CoreApiReplyDraftResponse }
  | {
      ok: false
      code: CoreApiError["error"]["code"]
      message: string
      fields?: { field: string; message: string }[]
      /** With draft_exists: the intent the thread already has. */
      live?: CoreApiMailLiveIntent
    }

/**
 * Drafts the reply a validated request asks for: the model's, or `body` when the owner picked a
 * text, sent rather than saved with `send`. Only a draft the owner asks for is shaped by their
 * memories.
 */
export type ReplyDrafter = (
  request: CoreApiReplyDraftRequest,
  role: "owner" | "assistant"
) => Promise<ReplyDraftResult>

/** The thread a reply goes to, as the synced messages have it. */
type ReplyThread = Pick<OwedThread, "ref" | "key" | "anchorSha256">

/** What a reply is for: an owed one, or a text conversation that owes none. */
interface Subject {
  /** What the thread's draft is stored by. */
  threadKey: string
  /** The conversation, for a text. Its draft is kept only while it is open. */
  chat: string | null
  /** Null when no reply is owed. */
  obligationId: number | null
  /** The message the reply is about. */
  seed: string
  connector: string
  /** Reads the thread when it is written to, for it can close while an earlier call runs. */
  thread: () => ReplyThread | undefined
}

interface Obligation {
  direction: string | null
  status: string
  threadKey: string | null
  seed: string
  source: string | null
}

function readObligation(db: DatabaseSync, id: number): Obligation | undefined {
  const row = db
    .prepare(
      "SELECT o.direction, o.status, o.thread_id, o.doc_id, d.source FROM obligations o LEFT JOIN documents d ON d.sha256 = o.doc_id WHERE o.id = ?"
    )
    .get(id)
  if (row === undefined) return undefined
  const text = (value: unknown): string | null =>
    typeof value === "string" ? value : null
  return {
    direction: text(row["direction"]),
    status: String(row["status"]),
    threadKey: text(row["thread_id"]),
    seed: String(row["doc_id"]),
    source: text(row["source"]),
  }
}

export function activityHref(intentId: string): string {
  return `/?open=done&intent=${encodeURIComponent(intentId)}`
}

type NoDraft = Extract<ReplyDraftResult, { ok: false }>

function noDraft(result: ProposalResult): NoDraft {
  if (result.status === "rate_limited")
    return { ok: false, code: "busy", message: "too many drafts this hour" }
  if (result.intents.some((i) => i.reason === "connector_disabled"))
    return {
      ok: false,
      code: "connector_paused",
      message: "the mail connector is paused",
    }
  if (result.intents.length > 0)
    return {
      ok: false,
      code: "no_draft",
      message: "the gate refused the draft",
    }
  if (result.status === "refused")
    return {
      ok: false,
      code: "no_draft",
      message: "the thread is too large to draft from",
    }
  if (result.status === "empty")
    return {
      ok: false,
      code: "no_draft",
      message: "the model proposed no draft",
    }
  return {
    ok: false,
    code: "no_draft",
    message: "the model's draft failed its checks twice",
  }
}

type Stored = Pick<ProposedIntent, "intentId" | "kind" | "tier" | "status">

/** The model's draft, through the proposer. */
async function modelDraft(
  deps: ReplyDraftDeps,
  { obligationId, seed, connector }: Subject
): Promise<Stored | NoDraft> {
  const result = await proposeIntents(
    {
      id: `reply-draft-${String(obligationId)}`,
      text: REPLY_DRAFT_REQUEST_TEXT,
      seed,
      kinds: ["email.draft"],
      connector,
      replyDraft: true,
    },
    {
      db: deps.db,
      queue: await deps.queue(),
      gate: deps.gate,
      limiter: deps.limiter,
      config: {
        budgetTokens: deps.budgetTokens(),
        maxIntentsPerRequest: 1,
        charsPerToken: deps.charsPerToken,
      },
      ...(deps.memory === undefined ? {} : { memory: deps.memory }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      timezone: await deps.timezone(),
    }
  )
  return (
    result.intents.find((i) => draftStateIsLive(i.status)) ?? noDraft(result)
  )
}

/** The open thread an obligation is on. */
function openThread(
  deps: ReplyDraftDeps,
  seed: string
): OwedThread | undefined {
  const key = threadKeyOf(deps.db, seed)
  if (key === undefined) return undefined
  const ref = threadSubjectId(key)
  return owedThreads(deps.db, deps.now?.() ?? new Date()).find(
    (owed) => owed.ref === ref
  )
}

const refusal = (message: string): NoDraft => ({
  ok: false,
  code: "no_draft",
  message,
})

type Chosen = { kind: Intent["kind"]; args: object; connector?: string }

/** A picked mail reply as one `email.reply` to the message it answers. */
function sentReply(
  db: DatabaseSync,
  target: ReplyTarget,
  connector: string,
  body: string
): Chosen | NoDraft {
  const mailbox = db
    .prepare(
      "SELECT mailbox_id FROM mail_message_mailboxes WHERE sha256 = ? ORDER BY mailbox_id LIMIT 1"
    )
    .get(target.sha256)?.["mailbox_id"]
  if (typeof mailbox !== "string")
    return refusal("the account this mail came to is not known")
  const { to } = replyRecipients(
    storedAddresses(db, target.sha256),
    false,
    mailbox
  )
  if (to.length === 0) return refusal("the thread names no address to reply to")
  return {
    kind: "email.reply",
    args: {
      messageId: target.inReplyToMessageId,
      messageSha256: target.sha256,
      replyAll: false,
      to,
      body,
    },
    connector,
  }
}

/** The chosen text as one intent. Who it goes to comes from the stored thread, never from a model. */
function chosenIntent(
  deps: ReplyDraftDeps,
  thread: ReplyThread | undefined,
  connector: string,
  body: string,
  send: boolean
): Chosen | NoDraft {
  if (thread !== undefined && isConversation(thread.key)) {
    const target = textTarget(deps.db, thread)
    if (target.copyOnly === "group")
      return refusal("a group conversation cannot be sent to; copy the text")
    if (target.to === null || target.service === null)
      return refusal(
        "only iMessage and SMS conversations can be sent to; copy the text"
      )
    return {
      kind: "messages.send",
      args: {
        conversation: target.conversation,
        to: target.to,
        service: target.service,
        text: body,
      },
    }
  }
  if (connector === MESSAGES_CONNECTOR)
    return refusal("the conversation is no longer indexed")
  const target =
    thread === undefined
      ? undefined
      : replyTarget(threadMails(deps.db, thread.key), thread.anchorSha256)
  if (target === undefined)
    return refusal("the thread names no address to reply to")
  if (send) return sentReply(deps.db, target, connector, body)
  return {
    kind: "email.draft",
    args: {
      to: [target.to],
      subject: target.subject,
      body,
      inReplyToMessageId: target.inReplyToMessageId,
    },
    connector,
  }
}

/** Why the gate would not take a text, by its reason code (ADR 0017, decision 8). */
const SEND_REFUSALS: Readonly<Record<string, string>> = {
  conversation_not_allowed: "the conversation is not on the approved list",
  conversation_not_found: "Messages no longer has this conversation",
  conversation_not_direct:
    "a group conversation cannot be sent to; copy the text",
  participants_changed: "the people in the conversation have changed",
  service_changed: "the conversation has moved to another service",
}

/** The owner's chosen text, as one proposal. */
async function chosenDraft(
  deps: ReplyDraftDeps,
  { seed, connector, thread: readThread }: Subject,
  body: string,
  send: boolean
): Promise<Stored | NoDraft> {
  const thread = readThread()
  const intent = chosenIntent(deps, thread, connector, body, send)
  if ("ok" in intent) return intent
  if (!deps.limiter.tryAcquire())
    return { ok: false, code: "busy", message: "too many drafts this hour" }
  const assembled = await assembleContext(
    deps.db,
    {
      seed: thread?.anchorSha256 ?? seed,
      task: "propose",
      budgetTokens: deps.budgetTokens(),
    },
    { charsPerToken: deps.charsPerToken, timezone: await deps.timezone() }
  )
  // The pack is only what the approval card shows as sources; the text is already written.
  const pack =
    "refused" in assembled
      ? await emptyContextPack(deps.db, deps.charsPerToken)
      : assembled
  const found = new Set<string>([
    ...pack.members.flatMap((member) => member.injectionReasons),
    ...((thread === undefined
      ? undefined
      : readPreparation(deps.db, thread.ref).stored
    )?.injectionReasons ?? []),
  ])
  const reasons = INJECTION_REASONS.filter((reason) => found.has(reason))
  let proposed: ProposeResult
  try {
    proposed = await deps.gate.propose({
      intent,
      origin: "reactive",
      sources: {
        contextPackId: pack.id,
        documentIds: pack.members.map((member) => member.sha256),
      },
      ...(reasons.length === 0 ? {} : { injection: { reasons } }),
    })
  } catch (error) {
    if (!(error instanceof GateRequestError)) throw error
    return refusal(
      connector === MESSAGES_CONNECTOR && error.status === 503
        ? "the Messages reader is not available"
        : "the gate refused the draft"
    )
  }
  if (draftStateIsLive(proposed.state))
    return {
      intentId: proposed.id,
      kind: intent.kind,
      tier: proposed.tier,
      status: proposed.state,
    }
  return proposed.reason === "connector_disabled"
    ? {
        ok: false,
        code: "connector_paused",
        message:
          connector === MESSAGES_CONNECTOR
            ? "the Messages connector is paused"
            : "the mail connector is paused",
      }
    : refusal(
        SEND_REFUSALS[proposed.reason ?? ""] ?? "the gate refused the draft"
      )
}

/**
 * `reply_drafts` holds the one intent a thread's draft is. A conversation that closed while the gate
 * was asked keeps nothing, as every other row about it.
 */
const noteFor = (
  deps: ReplyDraftDeps,
  { threadKey, chat, obligationId }: Subject
): Note => ({
  store: (intentId) => {
    const createdAt = (deps.now?.() ?? new Date()).toISOString()
    return writeQueueFor(deps.db).run(() => {
      deps.db
        .prepare(
          `INSERT INTO reply_drafts (thread_key, chat, obligation_id, intent_id, created_at)
           SELECT ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM message_chats WHERE chat = ?)
           ON CONFLICT (thread_key) DO UPDATE SET chat = excluded.chat,
             obligation_id = excluded.obligation_id, intent_id = excluded.intent_id,
             created_at = excluded.created_at`
        )
        .run(threadKey, chat, obligationId, intentId, createdAt, chat, chat)
    })
  },
  forget: (intentId) =>
    writeQueueFor(deps.db).run(() => {
      deps.db
        .prepare("DELETE FROM reply_drafts WHERE intent_id = ?")
        .run(intentId)
    }),
})

async function draft(
  deps: ReplyDraftDeps,
  subject: Subject,
  body: string | undefined,
  send: boolean
): Promise<ReplyDraftResult> {
  const status = await liveIntent(deps.db, deps.gate, subject.threadKey)
  if (status !== null) {
    const live = liveRow(status)
    return body === undefined
      ? {
          ok: true,
          status: 200,
          body: {
            ...live,
            activityHref: activityHref(live.intentId),
            created: false,
          },
        }
      : {
          ok: false,
          code: "draft_exists",
          message: "the thread already has a draft",
          live,
        }
  }

  if (body === undefined && subject.connector === MESSAGES_CONNECTOR)
    return {
      ok: false,
      code: "invalid",
      message: "pick one of the prepared texts",
      fields: [{ field: "body", message: "required for a text conversation" }],
    }

  const noting: ReplyDraftDeps = {
    ...deps,
    gate: {
      ...notedGate(deps.gate, noteFor(deps, subject)),
      status: deps.gate.status,
    },
  }
  const stored =
    body === undefined
      ? await modelDraft(noting, subject)
      : await chosenDraft(noting, subject, body, send)
  if ("ok" in stored) return stored

  return {
    ok: true,
    status: 201,
    body: {
      intentId: stored.intentId,
      kind: stored.kind,
      tier: stored.tier,
      state: stored.status,
      activityHref: activityHref(stored.intentId),
      created: true,
    },
  }
}

/** The reply an obligation asks for, or why there is none to give. */
function owedSubject(deps: ReplyDraftDeps, id: number): Subject | NoDraft {
  const obligation = readObligation(deps.db, id)
  if (obligation === undefined)
    return { ok: false, code: "not_found", message: "no such obligation" }
  const { threadKey, seed } = obligation
  if (obligation.direction !== "owed" || threadKey === null)
    return {
      ok: false,
      code: "invalid",
      message: "the obligation is not a reply owed",
      fields: [{ field: "obligationId", message: "not a reply owed" }],
    }
  if (obligation.status !== "open")
    return {
      ok: false,
      code: "invalid_transition",
      message: "the obligation is not open",
    }
  const connector =
    obligation.source === null ? undefined : DRAFT_CONNECTORS[obligation.source]
  if (connector === undefined)
    return {
      ok: false,
      code: "invalid",
      message: "the thread's mail has no draft connector",
      fields: [{ field: "obligationId", message: "no draft connector" }],
    }
  const key = threadKeyOf(deps.db, seed)
  return {
    threadKey,
    chat: key !== undefined && isConversation(key) ? chatOf(key) : null,
    obligationId: id,
    seed,
    connector,
    thread: () => openThread(deps, seed),
  }
}

/** The reply to a text conversation that owes none. Its key is the one an owed reply on it has. */
function textSubject({ db }: ReplyDraftDeps, chat: string): Subject | NoDraft {
  const thread = openConversation(db, chat)
  return thread === undefined
    ? { ok: false, code: "not_found", message: "no such conversation" }
    : {
        threadKey: thread.ref,
        chat,
        obligationId: null,
        seed: thread.anchorSha256,
        connector: MESSAGES_CONNECTOR,
        thread: () => openConversation(db, chat),
      }
}

/**
 * The POST /replies/draft work. The request names an open owed-reply obligation, whose anchor
 * message's thread the reply is drafted from, or the chat of an open text conversation. Errors:
 * not_found (no such obligation, or no such conversation open), invalid (not an owed reply, a text
 * conversation with no text picked, mail no draft writer handles, or a text that is blank or still
 * has a gap to fill), invalid_transition (the obligation is not open), draft_exists (a text was sent
 * while the thread has a live draft), connector_paused, no_draft, and busy when the hourly draft
 * limit is reached. A gate that cannot be reached, or whose answer is lost, is thrown for the handler
 * to answer.
 */
export function createReplyDrafter({
  memory,
  ...rest
}: ReplyDraftDeps): ReplyDrafter {
  // Per thread, the tail of the calls running for it: a call starts once the one before settled.
  const running = new Map<string, Promise<unknown>>()

  return async (request, role) => {
    const deps: ReplyDraftDeps =
      role === "owner" && memory !== undefined ? { ...rest, memory } : rest
    const subject =
      "chat" in request
        ? textSubject(deps, request.chat)
        : owedSubject(deps, request.obligationId)
    if ("ok" in subject) return subject
    const { body } = request
    // A text conversation is always sent to, so only an owed reply says which.
    const send = "send" in request && request.send === true

    if (send && body === undefined)
      return {
        ok: false,
        code: "invalid",
        message: "pick the text to send",
        fields: [{ field: "body", message: "required to send" }],
      }
    if (body !== undefined && (body.trim() === "" || hasGapMarker(body)))
      return {
        ok: false,
        code: "invalid",
        message: "the reply is not finished",
        fields: [
          {
            field: "body",
            message:
              body.trim() === ""
                ? "must not be blank"
                : "fill in or remove every [[gap]] first",
          },
        ],
      }

    const { threadKey } = subject
    const before = running.get(threadKey) ?? Promise.resolve()
    const start = (): Promise<ReplyDraftResult> =>
      draft(deps, subject, body, send)
    const run = before.then(start, start)
    running.set(threadKey, run)
    try {
      return await run
    } finally {
      if (running.get(threadKey) === run) running.delete(threadKey)
    }
  }
}
