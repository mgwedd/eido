import type { DatabaseSync } from "node:sqlite"
import type { CoreApiReplyPreparation } from "@eido/schemas"
import { messageSender } from "../context/assemble"
import { compactMessage } from "../context/compact"
import type { ThreadKey } from "../digest/thread"
import { LIVE_DOCUMENT_PREDICATE, OCCURRED_AT } from "../index/heads"
import { countMatches, search } from "../index/search"
import { normalize, tokenize } from "../index/text"
import type { ThreadMail } from "./thread"

// Other mail and documents on the same matter, found from the index alone and only within the
// thread's entity. The strongest reason wins, and each other thread is named once.

export type RelatedReason = CoreApiReplyPreparation["related"][number]["reason"]

export type RelatedItem = CoreApiReplyPreparation["related"][number] & {
  /** The passage around what matched, for the prompt. Never served. */
  excerpt: string
  /** Who wrote it, for the prompt of a text; undefined for a document. Never served. */
  from: string | undefined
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
const PHONE_DIGITS = 9
const PHONE = /\+?\(?\d[\d ().-]{7,20}\d/gu
const MAX_WORDS_WEIGHED = 20
/** Words a text uses without saying what it is about. */
const COMMON_WORDS = new Set(
  "about after again another anyone anything around because before being bring could doing every everyone going gonna great having hello leave maybe might morning never nothing okay other please possible really right should since someone something sorry still sure thank thanks their there these thing things think those today tomorrow tonight until wanna wanted where which while would yeah yesterday".split(
    " "
  )
)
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
    `SELECT d.source, d.source_ref, d.mime, t.title, t.body, ${OCCURRED_AT} AS occurred_at,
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

/** Reads who wrote an item: a mail's address, or the name of who texted, never their number. */
function writerReader(
  db: DatabaseSync
): (item: Candidate) => string | undefined {
  const mail = db.prepare(
    "SELECT address AS writer FROM mail_addresses WHERE sha256 = ? AND role = 'from' ORDER BY position LIMIT 1"
  )
  const message = db.prepare(
    `SELECT CASE f.from_me WHEN 1 THEN 'owner' ELSE coalesce(p.name, 'someone else') END AS writer
     FROM message_facts f LEFT JOIN message_people p
       ON p.chat = f.chat AND lower(p.handle) = lower(f.sender) WHERE f.sha256 = ?`
  )
  return ({ source, sha256 }) =>
    text((source === "messages" ? message : mail).get(sha256)?.["writer"]) ??
    undefined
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

const digitsOf = (value: string): string => value.replace(/\D/gu, "")

/** The end of a phone number, which is the same with and without its country code. */
const phoneTail = (value: string): string | undefined => {
  const digits = digitsOf(value)
  return digits.length < PHONE_DIGITS ? undefined : digits.slice(-PHONE_DIGITS)
}

/** The ends of the phone numbers written in a text, such as a signature. */
const phonesIn = (value: string): Set<string> =>
  new Set(
    [...value.matchAll(PHONE)].flatMap((match) => phoneTail(match[0]) ?? [])
  )

/**
 * The words that say what a text is about, for a conversation has no subject: the two that the
 * fewest indexed documents use, out of those at least one other document can share.
 */
export function rareWords(db: DatabaseSync, body: string): string[] {
  const words = [...new Set(tokenize(body))].filter(
    (word) =>
      word.length > MIN_WORD && !/\d/u.test(word) && !COMMON_WORDS.has(word)
  )
  return words
    .slice(0, MAX_WORDS_WEIGHED)
    .map((word) => ({
      word,
      uses: countMatches(db, { text: word, fuzzy: false }),
    }))
    .filter(({ uses }) => uses > 1)
    .sort((a, b) => a.uses - b.uses)
    .slice(0, 2)
    .map(({ word }) => word)
}

/** What related items are looked up from: a mail thread's mails, or a conversation's texts. */
export type RelatedSubject = Pick<
  ThreadMail,
  "sourceRef" | "messageId" | "title" | "from" | "body"
>

/**
 * Up to five related items, strongest reason first. `person` is the address or phone number the
 * reply goes to, null for a group. `about` are the words to search for, the subject's by default.
 */
export function findRelated(
  db: DatabaseSync,
  key: ThreadKey,
  mails: readonly RelatedSubject[],
  person: string | null,
  about?: readonly string[]
): RelatedItem[] {
  const read = reader(db, key.entityId)
  const writerOf = writerReader(db)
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
      // A text has no subject; who wrote it says what it is.
      title:
        (item.source === "messages"
          ? messageSender(db, item.sha256)
          : item.title
        )?.slice(0, MAX_TITLE) ?? null,
      date: item.date,
      reason,
      detail: detail.slice(0, MAX_DETAIL),
      excerpt: excerptOf(item, detail),
      from: writerOf(item),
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

  if (person !== null) {
    const fromPerson = db
      .prepare(
        `SELECT DISTINCT a.sha256, t.occurred_at FROM mail_addresses a
         JOIN documents d ON d.sha256 = a.sha256
         JOIN document_text t ON t.sha256 = a.sha256
         WHERE lower(a.address) = ? AND d.entity_id IS ?
           AND NOT (d.source = ? AND t.thread_id IS ?)
         ORDER BY t.occurred_at DESC, a.sha256 LIMIT ?`
      )
      .all(
        person.toLowerCase(),
        key.entityId,
        key.source,
        key.threadId,
        SEARCH_LIMIT
      )
      .map((row) => String(row["sha256"]))
    for (const sha256 of fromPerson) add(read(sha256), "same_person", person)

    // Their texts, by the same address or by a phone number they wrote in a mail of the thread.
    const phones = phonesIn(
      mails
        .filter((mail) => mail.from.toLowerCase() === person.toLowerCase())
        .map((mail) => mail.body)
        .join("\n")
    )
    const handles = db
      .prepare(
        "SELECT DISTINCT sender FROM message_facts WHERE from_me = 0 AND sender IS NOT NULL"
      )
      .all()
      .map((row) => String(row["sender"]))
      .filter((handle) => {
        const tail = handle.includes("@") ? undefined : phoneTail(handle)
        return (
          handle.toLowerCase() === person.toLowerCase() ||
          (tail !== undefined && phones.has(tail))
        )
      })
    const texts = db
      .prepare(
        `SELECT f.sender, f.sha256 FROM message_facts f
         CROSS JOIN document_text t ON t.sha256 = f.sha256
         WHERE f.sender IN (SELECT value FROM json_each(?)) AND f.chat <> ?
         ORDER BY t.occurred_at DESC, f.sha256 LIMIT ?`
      )
      .all(
        JSON.stringify(handles),
        key.threadId.replace(/^messages:/u, ""),
        SEARCH_LIMIT
      )
    for (const row of texts)
      add(read(String(row["sha256"])), "same_person", String(row["sender"]))

    // Mail that gives the phone number the owner is texting with.
    const tail = person.includes("@") ? undefined : phoneTail(person)
    // It is indexed in the groups it was written in, or whole when it was written in one piece.
    const digits = digitsOf(person)
    if (tail !== undefined)
      for (const part of new Set([tail.slice(-4), digits.slice(-10), digits]))
        for (const item of matches(part))
          if (
            item?.source !== "messages" &&
            phonesIn(item?.body ?? "").has(tail)
          )
            add(item, "same_person", person)
  }

  const words =
    about ??
    [...new Set(tokenize(subject))]
      .filter((word) => word.length >= MIN_WORD && !/\d/u.test(word))
      .slice(0, MAX_SEARCH_WORDS)
  if (words.length >= 2)
    for (const item of matches(words.join(" ")))
      add(item, "search_match", words.join(" "))

  return items
}
