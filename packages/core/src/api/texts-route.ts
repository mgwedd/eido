import type { DatabaseSync } from "node:sqlite"
import type { IntentClient } from "@eido/gate"
import { validateCoreApiTextsWaiting } from "@eido/schemas"
import type {
  CoreApiTextsClearRequest,
  CoreApiTextsClearResponse,
  CoreApiTextsWaiting,
} from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { syncTextObligations } from "../obligations/texts"
import type { TextObligationsConfig } from "../obligations/texts"
import { conversationKey, textTarget } from "../prepared/conversation"
import { briefState, preparedState } from "../prepared/state"
import { owedThreads } from "../prepared/thread"
import type { OwedThread } from "../prepared/thread"
import { clearConversations, restoreConversations } from "../texts/clear"
import { waitingConversations } from "../texts/waiting"
import type { WaitingConversation } from "../texts/waiting"
import { liveIntents, liveRow } from "./reply-draft-live"

// The text conversations that wait for the owner, and the mark that sorts one (texts/). Both read
// and write core's own data only: nothing here reaches Messages, and the gate is only asked which
// conversations have a reply that waits or was sent.

export const TEXTS_WAITING_PATH = "/texts/waiting"
export const TEXTS_CLEAR_PATH = "/texts/clear"

export interface TextsDeps {
  db: DatabaseSync
  /** The owner's name and zone and the senders that never wait, as the reply pass reads them. */
  rules: () => Promise<Omit<TextObligationsConfig, "db">>
  /** Whether a local model prepares briefs and drafts. */
  prepares: boolean
  /** Says which conversations have a live intent. */
  gate: Pick<IntentClient, "status">
  /** The longest the list waits for the gate, for all conversations together. */
  liveWaitMs?: number
  /** Asks for a new reply pass and preparation run after a change. */
  changed: () => void
}

const MAX_ROWS = 200

type Row = CoreApiTextsWaiting["conversations"][number]
type Prepared = Pick<Row, "brief" | "preparation" | "drafts" | "obligationId">

function preparedFor(
  db: DatabaseSync,
  waiting: WaitingConversation,
  owed: OwedThread | undefined
): Prepared {
  if (owed === undefined) {
    const { state, brief } = briefState(
      db,
      conversationKey(waiting),
      waiting.threadId
    )
    return { brief, preparation: state, drafts: 0, obligationId: null }
  }
  const { state, preparation } = preparedState(db, owed)
  return {
    brief:
      preparation === null
        ? null
        : {
            topic: preparation.topic ?? null,
            summary: preparation.summary,
            outOfDate: preparation.outOfDate,
            injectionSuspected: preparation.injectionSuspected,
          },
    preparation: state,
    drafts: preparation?.options.length ?? 0,
    obligationId: owed.obligationIds[0] ?? null,
  }
}

export async function textsWaitingRoute(
  deps: TextsDeps,
  now: Date
): Promise<CoreApiTextsWaiting> {
  const { db } = deps
  const waiting = waitingConversations(now, { ...(await deps.rules()), db })
  const listed = waiting.slice(0, MAX_ROWS)
  const live = await liveIntents(
    db,
    deps.gate,
    listed.map(({ threadId }) => threadId),
    deps.liveWaitMs
  )
  const owed = new Map(
    owedThreads(db, now).map((thread) => [thread.ref, thread])
  )
  const checked = validateCoreApiTextsWaiting({
    conversations: listed.map((conversation): Row => {
      const prepared = preparedFor(
        db,
        conversation,
        owed.get(conversation.threadId)
      )
      const status = live.get(conversation.threadId)
      const { chat, documentId, group, title, people } = conversation
      const { since, newestAt, seen, unanswered, asks } = conversation
      return {
        chat,
        documentId,
        group,
        title,
        people,
        since,
        newestAt,
        seen,
        unanswered,
        asks,
        ...prepared,
        preparation: deps.prepares ? prepared.preparation : null,
        copyOnly:
          textTarget(db, {
            key: conversationKey(conversation),
            anchorSha256: documentId,
          }).copyOnly ?? null,
        live: status === undefined ? null : liveRow(status),
      }
    }),
    total: waiting.length,
  })
  // The message names paths only, never a value.
  if (!checked.ok) throw new Error("waiting texts validation failed")
  return checked.value
}

export async function textsClearRoute(
  deps: TextsDeps,
  request: CoreApiTextsClearRequest,
  now: Date
): Promise<CoreApiTextsClearResponse> {
  const { db } = deps
  if (request.cleared) {
    const changed = await clearConversations(db, request.chats)
    deps.changed()
    return { chats: changed, cleared: true }
  }
  const rules = await deps.rules()
  const changed = await restoreConversations(db, request.chats)
  // Closes again what was answered meanwhile, so that the answer already tells the truth.
  await writeQueueFor(db).run(() => syncTextObligations(now, { ...rules, db }))
  deps.changed()
  return { chats: changed, cleared: false }
}
