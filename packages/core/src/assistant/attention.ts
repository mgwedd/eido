import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantAttention } from "@eido/schemas"
import { compactMessage } from "../context/compact"
import { counterpartyReader } from "../index/counterparty"
import { isConversation } from "../prepared/conversation"
import { relatedExcerpt } from "../prepared/related"
import { preparedState } from "../prepared/state"
import { owedThreads, threadMails } from "../prepared/thread"
import type { OwedThread } from "../prepared/thread"
import { ASSISTANT_SOURCES } from "./ask"
import { ageDays } from "./replies"

// What needs the owner's attention, for a remote assistant (#1460, ADR 0018): the summaries core
// already wrote for the owed replies. No model runs, whatever the job asks: a thread without a
// current summary is only counted. Its text conversations are not even counted, since nothing about
// the owner's texts leaves the Mac (ADR 0017). The draft replies and the quoted deadline stay here.

/** Characters of material in one answer; the gate refuses a body over its limit. */
const MATERIAL_BUDGET = 100_000

type Thread = GateAssistantAttention["threads"][number]

/**
 * What the thread's summary was written from: its mails, and the passages of related items. Null
 * when one of those is gone, since a copy of it could then not be told, or comes from a source that
 * an answer may not draw on.
 */
function materialOf(
  thread: OwedThread,
  db: DatabaseSync,
  related: readonly { documentId: string; source: string; detail: string }[]
): string | null {
  const texts = threadMails(db, thread.key).map(
    (mail) =>
      compactMessage({
        from: mail.from,
        to: mail.to,
        date: mail.date,
        subject: mail.title,
        body: mail.body,
      }).text
  )
  for (const item of related) {
    // Message text was never shown to the model that wrote the summary.
    if (item.source === "messages") continue
    if (!ASSISTANT_SOURCES.some((source) => source === item.source)) return null
    const excerpt = relatedExcerpt(
      db,
      thread.key.entityId,
      item.documentId,
      item.detail
    )
    if (excerpt === undefined) return null
    texts.push(excerpt)
  }
  return texts.join("\n\n")
}

export function needsAttention(
  db: DatabaseSync,
  limit: number,
  now: Date
): GateAssistantAttention {
  const owed = owedThreads(db, now).filter(
    (thread) => !isConversation(thread.key)
  )
  const nameOf = counterpartyReader(db)
  const anchor = db.prepare(
    `SELECT t.occurred_at, t.title, (SELECT address FROM mail_addresses a
       WHERE a.sha256 = t.sha256 AND a.role = 'from' ORDER BY a.position LIMIT 1) AS sender
     FROM document_text t WHERE t.sha256 = ?`
  )
  const threads: Thread[] = []
  let left = MATERIAL_BUDGET
  for (const thread of owed) {
    if (threads.length === limit) break
    const { state, preparation } = preparedState(db, thread)
    if (
      state !== "ready" ||
      preparation === null ||
      preparation.injectionSuspected
    )
      continue
    const material = materialOf(thread, db, preparation.related)
    if (material === null || material.length > left) continue
    left -= material.length
    const row = anchor.get(thread.anchorSha256) ?? {}
    const sender = typeof row["sender"] === "string" ? row["sender"] : null
    const subject = typeof row["title"] === "string" ? row["title"].trim() : ""
    threads.push({
      person: nameOf(thread.anchorSha256, sender, "owed"),
      subject: subject === "" ? null : subject.slice(0, 200),
      days: ageDays(
        typeof row["occurred_at"] === "string" ? row["occurred_at"] : null,
        now
      ),
      summary: preparation.summary,
      ask: preparation.ask?.text ?? null,
      material,
    })
  }
  return { owed: owed.length, threads }
}
