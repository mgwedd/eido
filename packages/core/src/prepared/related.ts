import type { DatabaseSync } from "node:sqlite"
import type { CoreApiReplyPreparation } from "@eido/schemas"
import { compactMessage } from "../context/compact"
import type { ThreadKey } from "../digest/thread"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { search } from "../index/search"
import { normalize, tokenize } from "../index/text"
import type { ThreadMail } from "./thread"

// Other mail and documents on the same matter, found from the index alone and only within the
// thread's entity. The strongest reason wins, and each other thread is named once.

export type RelatedReason = CoreApiReplyPreparation["related"][number]["reason"]

export type RelatedItem = CoreApiReplyPreparation["related"][number] & {
  /** The passage around what matched, for the prompt. Never served. */
  excerpt: string
}

const MAX_RELATED = 5
/** The weaker reasons may fill only part of the list. */
const MAX_PER_REASON: Readonly<Record<RelatedReason, number>> = {
  same_reference: MAX_RELATED,
  same_subject: MAX_RELATED,
  same_person: 2,
  search_match: 2,
}
const MAX_REFERENCES = 5
const MAX_SEARCH_WORDS = 4
const MIN_WORD = 4
const SEARCH_LIMIT = 50
const EXCERPT_CHARS = 300
const MAX_TITLE = 300
const MAX_DETAIL = 200

const LABELLED_REFERENCE =
  /\b(?:invoice|order|case|ref|reference|ticket|booking|policy|claim|contract|quote|account)\b\.?(?:\s*(?:no\.?|nr\.?|number|id))?\s*[#:]?\s*([a-z0-9][a-z0-9/-]{4,30})/giu
const CODE_REFERENCE = /\b[A-Z]{2,6}[-/]?\d[A-Z0-9]*(?:[-/][A-Z0-9]+)*\b/gu
const DATE = /^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}$/u
const REPLY_PREFIX = /^(?:\s*(?:re|fwd?|aw|wg)\s*:)+/iu

/** The reference numbers (invoice, case, order) named in a text, in order. */
export function referencesIn(text: string): string[] {
  const found = [
    ...[...text.matchAll(LABELLED_REFERENCE)].map((match) => match[1] ?? ""),
    ...[...text.matchAll(CODE_REFERENCE)].map((match) => match[0]),
  ]
    .map((reference) => reference.replace(/[-/]+$/u, ""))
    .filter(
      (reference) =>
        reference.length >= 5 &&
        reference.replace(/\D/gu, "").length >= 3 &&
        !DATE.test(reference)
    )
  return [
    ...new Map(
      found.map((reference) => [reference.toLowerCase(), reference])
    ).values(),
  ]
}

const bareSubject = (title: string): string =>
  normalize(title.replace(REPLY_PREFIX, "")).replace(/\s+/gu, " ").trim()

interface Candidate {
  sha256: string
  source: string
  sourceRef: string
  mime: string
  title: string | null
  body: string
  date: string | null
  threadId: string | null
  messageId: string | null
  attachmentOf: string | null
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

function reader(
  db: DatabaseSync,
  entityId: string | null
): (sha256: string) => Candidate | undefined {
  const query = db.prepare(
    `SELECT d.source, d.source_ref, d.mime, t.title, t.body, t.occurred_at,
       t.thread_id, t.message_id, t.attachment_of
     FROM documents d JOIN document_text t ON t.sha256 = d.sha256
     WHERE d.sha256 = ? AND d.entity_id IS ? AND ${LIVE_DOCUMENT_PREDICATE}`
  )
  return (sha256) => {
    const row = query.get(sha256, entityId)
    if (row === undefined) return undefined
    return {
      sha256,
      source: String(row["source"]),
      sourceRef: String(row["source_ref"]),
      mime: String(row["mime"]),
      title: text(row["title"]),
      body: String(row["body"]),
      date: text(row["occurred_at"]),
      threadId: text(row["thread_id"]),
      messageId: text(row["message_id"]),
      attachmentOf: text(row["attachment_of"]),
    }
  }
}

/** The start of the text, or the part around the first place `near` appears. */
function excerptOf(item: Candidate, near: string): string {
  const body =
    item.mime === "message/rfc822"
      ? compactMessage({
          from: "",
          to: [],
          date: "",
          subject: "",
          body: item.body,
        })
          .text.split("\n")
          .slice(1)
          .join("\n")
      : item.body
  const flat = body.replace(/\s+/gu, " ").trim()
  const at = flat.toLowerCase().indexOf(near.toLowerCase())
  const start = Math.max(0, at - EXCERPT_CHARS / 2)
  return flat.slice(start, start + EXCERPT_CHARS)
}

/** Up to five related items, strongest reason first. `person` is the address the reply goes to. */
export function findRelated(
  db: DatabaseSync,
  key: ThreadKey,
  mails: readonly ThreadMail[],
  person: string
): RelatedItem[] {
  const read = reader(db, key.entityId)
  const own = {
    refs: new Set(mails.map((mail) => mail.sourceRef)),
    messageIds: new Set(mails.map((mail) => mail.messageId)),
  }
  const seen = new Set<string>()
  const perReason = new Map<RelatedReason, number>()
  const items: RelatedItem[] = []

  const isOwn = (item: Candidate): boolean =>
    (item.source === key.source &&
      (item.threadId === key.threadId ||
        own.refs.has(item.sourceRef) ||
        (item.attachmentOf !== null && own.refs.has(item.attachmentOf)))) ||
    // The same mail, stored by another connector.
    (item.messageId !== null && own.messageIds.has(item.messageId))

  const add = (
    item: Candidate | undefined,
    reason: RelatedReason,
    detail: string
  ): void => {
    if (item === undefined || item.body.trim() === "" || isOwn(item)) return
    const used = perReason.get(reason) ?? 0
    if (items.length >= MAX_RELATED || used >= MAX_PER_REASON[reason]) return
    const group = JSON.stringify([
      item.source,
      item.threadId ?? item.attachmentOf ?? item.sourceRef,
    ])
    if (seen.has(group)) return
    seen.add(group)
    perReason.set(reason, used + 1)
    items.push({
      documentId: item.sha256,
      source: item.source,
      title: item.title?.slice(0, MAX_TITLE) ?? null,
      date: item.date,
      reason,
      detail: detail.slice(0, MAX_DETAIL),
      excerpt: excerptOf(item, detail),
    })
  }

  const matches = (words: string): (Candidate | undefined)[] =>
    search(db, { text: words, fuzzy: false, limit: SEARCH_LIMIT }).map((hit) =>
      read(hit.sha256)
    )

  const references = referencesIn(
    [...mails]
      .reverse()
      .map((mail) => `${mail.title}\n${mail.body}`)
      .join("\n")
  ).slice(0, MAX_REFERENCES)
  for (const reference of references)
    for (const item of matches(reference))
      // The index matches the parts of a reference anywhere in a document; require it whole.
      if (
        `${item?.title ?? ""}\n${item?.body ?? ""}`
          .toLowerCase()
          .includes(reference.toLowerCase())
      )
        add(item, "same_reference", reference)

  const subject = bareSubject(mails.at(-1)?.title ?? "")
  if (subject.length >= MIN_WORD)
    for (const item of matches(subject))
      if (bareSubject(item?.title ?? "") === subject)
        add(item, "same_subject", subject)

  const fromPerson = db
    .prepare(
      `SELECT DISTINCT a.sha256, t.occurred_at FROM mail_addresses a
       JOIN documents d ON d.sha256 = a.sha256
       JOIN document_text t ON t.sha256 = a.sha256
       WHERE lower(a.address) = ? AND d.entity_id IS ?
         AND NOT (d.source = ? AND t.thread_id IS ?)
       ORDER BY t.occurred_at DESC, a.sha256 LIMIT ?`
    )
    .all(person, key.entityId, key.source, key.threadId, SEARCH_LIMIT)
  for (const row of fromPerson)
    add(read(String(row["sha256"])), "same_person", person)

  const words = [...new Set(tokenize(subject))]
    .filter((word) => word.length >= MIN_WORD && !/\d/u.test(word))
    .slice(0, MAX_SEARCH_WORDS)
  if (words.length >= 2)
    for (const item of matches(words.join(" ")))
      add(item, "search_match", words.join(" "))

  return items
}
