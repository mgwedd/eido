import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { TitledText } from "../access/text"
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import { LIVE_DOCUMENT_PREDICATE, OCCURRED_AT } from "../index/heads"
import { shownAs } from "../texts/people"
import { fence, plainContent, toMaterial } from "../inference/fence"
import { COMPACTION_LEGEND, compactMessage } from "./compact"
import { mailSignalNotes } from "./mail-signals"
import { shownTime } from "./owners-time"
import {
  type ContextPack,
  ESTIMATE_BOUNDARY,
  type MemberEdge,
  type PackBlock,
  type PackMember,
  blockParts,
  packIdFor,
  packParts,
  packText,
  storeContextPack,
} from "./pack-store"
import type { TaskType } from "./tools"

export interface ContextRefusal {
  refused: true
  reason: "seed_too_large"
  seedTokens: number
  budgetTokens: number
}

export interface AssembleArgs {
  /** sha256 of the triggering document. */
  seed: string
  /** The task the pack is for; the caller takes `budgetTokens` from `ContextBudgets[task]`. */
  task: TaskType
  budgetTokens: number
}

export interface AssembleOptions {
  /** The owner's IANA time zone: the pack's dates are shown on its clock. */
  timezone: string
  /** Characters per estimated token, as configured for the model client. */
  charsPerToken?: number
  /** False keeps no record of the pack: nothing is written. */
  store?: boolean
}

const MAX_DEPTH = 2
/** The index source of Messages documents (ADR 0017). */
const MESSAGES_SOURCE = "messages"
type NeighbourEdge = Exclude<MemberEdge, "seed">
const EDGE_RANK: Record<NeighbourEdge, number> = {
  reply: 0,
  thread: 1,
  attachment: 2,
}

interface Doc {
  sha256: string
  source: string
  sourceRef: string
  title: string
  body: string
  /** What documents are ordered by: as stored, or the date of one with no time. */
  occurredAt: string
  /** On the owner's clock, as the model and the owner read it; empty when it is unknown or hidden. */
  when: string
  messageId: string | undefined
  inReplyTo: string | undefined
  references: string[]
  threadId: string | undefined
  attachmentOf: string | undefined
}

interface Chosen {
  doc: Doc
  edge: MemberEdge
  entry: PackBlock
  tokens: number
}

interface Neighbour {
  doc: Doc
  edge: NeighbourEdge
}

const SELECT_DOC = `SELECT d.sha256, d.source, d.source_ref, t.title, t.body, ${OCCURRED_AT} AS occurred_at, t.message_id,
  t.in_reply_to, t.references_json, t.thread_id, t.attachment_of
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256`

const optional = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

function parseReferences(value: unknown): string[] {
  if (typeof value !== "string") return []
  const parsed: unknown = JSON.parse(value)
  return Array.isArray(parsed)
    ? parsed.filter((r): r is string => typeof r === "string" && r !== "")
    : []
}

function toDoc(row: Record<string, unknown>, timezone: string): Doc {
  const occurredAt = optional(row["occurred_at"]) ?? ""
  return {
    sha256: String(row["sha256"]),
    source: String(row["source"]),
    sourceRef: String(row["source_ref"]),
    title: optional(row["title"]) ?? "",
    body: String(row["body"]),
    occurredAt,
    when: shownTime(occurredAt, timezone),
    messageId: optional(row["message_id"]),
    inReplyTo: optional(row["in_reply_to"]),
    references: parseReferences(row["references_json"]),
    threadId: optional(row["thread_id"]),
    attachmentOf: optional(row["attachment_of"]),
  }
}

const present = (values: (string | undefined)[]): string =>
  JSON.stringify([
    ...new Set(values.filter((v): v is string => v !== undefined)),
  ])

/**
 * Documents one edge away from any frontier document, excluding those already visited. A document
 * found only by a Message-ID header (In-Reply-To or References, which anyone can write) must be in
 * the same mailbox as the frontier document and share a participant address (from, to or cc) with
 * it. The mailbox's own address does not count: every message in the mailbox has it.
 */
function neighbours(
  db: DatabaseSync,
  frontier: Doc[],
  visited: Set<string>,
  timezone: string
): Doc[] {
  const list = "(SELECT value FROM json_each(?))"
  const msgIds = present(frontier.map((d) => d.messageId))
  return db
    .prepare(
      `${SELECT_DOC} WHERE ${LIVE_DOCUMENT_PREDICATE} AND d.sha256 NOT IN ${list} AND (
        (
          (
            t.message_id IN ${list}
            OR t.in_reply_to IN ${list}
            OR EXISTS (SELECT 1 FROM json_each(t.references_json) r WHERE r.value IN ${list})
          )
          AND EXISTS (
            SELECT 1 FROM mail_message_mailboxes cm
            JOIN mail_message_mailboxes fm ON fm.mailbox_id = cm.mailbox_id
            JOIN mail_addresses fa ON fa.sha256 = fm.sha256
            JOIN mail_addresses ca ON lower(ca.address) = lower(fa.address)
            WHERE cm.sha256 = d.sha256 AND fm.sha256 IN ${list}
              AND ca.sha256 = d.sha256
              AND fa.role IN ('from', 'to', 'cc') AND ca.role IN ('from', 'to', 'cc')
              AND lower(ca.address) <> cm.mailbox_id
          )
        )
        OR t.thread_id IN ${list}
        OR t.attachment_of IN ${list}
        OR d.source_ref IN ${list}
      )`
    )
    .all(
      JSON.stringify([...visited]),
      present(frontier.flatMap((d) => [d.inReplyTo, ...d.references])),
      msgIds,
      msgIds,
      present(frontier.map((d) => d.sha256)),
      present(frontier.map((d) => d.threadId)),
      present(frontier.map((d) => d.sourceRef)),
      present(frontier.map((d) => d.attachmentOf))
    )
    .map((row) => toDoc(row, timezone))
}

/** The strongest edge between a document and any frontier document. */
function edgeTo(doc: Doc, frontier: Doc[]): NeighbourEdge {
  let best: NeighbourEdge = "attachment"
  for (const f of frontier) {
    const reply =
      (doc.messageId !== undefined &&
        (doc.messageId === f.inReplyTo ||
          f.references.includes(doc.messageId))) ||
      (f.messageId !== undefined &&
        (doc.inReplyTo === f.messageId || doc.references.includes(f.messageId)))
    if (reply) return "reply"
    if (doc.threadId !== undefined && doc.threadId === f.threadId)
      best = "thread"
  }
  return best
}

/** Walk header edges (reply chain, thread, attachments) from the seed, to depth 2. */
function walk(db: DatabaseSync, seed: Doc, timezone: string): Neighbour[] {
  const visited = new Set([seed.sha256])
  const found: Neighbour[] = []
  let frontier = [seed]
  for (let depth = 1; depth <= MAX_DEPTH && frontier.length > 0; depth++) {
    const next = neighbours(db, frontier, visited, timezone)
    for (const doc of next) {
      visited.add(doc.sha256)
      found.push({ doc, edge: edgeTo(doc, frontier) })
    }
    frontier = next
  }
  return found
}

function addresses(db: DatabaseSync, sha256: string, role: string): string[] {
  return db
    .prepare(
      "SELECT address FROM mail_addresses WHERE sha256 = ? AND role = ? ORDER BY position"
    )
    .all(sha256, role)
    .map((r) => String(r["address"]))
}

/** What a reader outside the Mac may have of a document (ADR 0023). */
export interface EntryView {
  /** The title and the text as this reader may have them. */
  item: (item: TitledText) => TitledText
  /** Who it is from or to, as this reader may have it: nothing where people are hidden. */
  person: (who: string) => string
  /** Whether the reader may know when it was. */
  when: boolean
}

/** These people as a reader may have them, without those it gets nothing of. */
export const peopleFor = (
  view: EntryView | undefined,
  people: readonly string[]
): string[] =>
  view === undefined
    ? [...people]
    : people.map(view.person).filter((who) => who !== "")

/** The member's text as the model and the owner read it: compacted, then normalized. */
function memberBody(db: DatabaseSync, doc: Doc, view?: EntryView): string {
  if (doc.attachmentOf !== undefined)
    return `${doc.title} | ${doc.when}\n${doc.body}`
  return compactMessage({
    from: peopleFor(view, addresses(db, doc.sha256, "from")).join(", "),
    to: peopleFor(view, addresses(db, doc.sha256, "to")),
    date: doc.when,
    subject: doc.title,
    body: doc.body,
  }).text
}

/**
 * Who sent a Messages document: the name the owner's contacts give them and their handle, or the
 * handle alone; absent when the owner sent it.
 */
export function messageSender(
  db: DatabaseSync,
  sha256: string
): string | undefined {
  const row = db
    .prepare(
      `SELECT f.sender, p.name FROM message_facts f LEFT JOIN message_people p
         ON p.chat = f.chat AND lower(p.handle) = lower(f.sender) WHERE f.sha256 = ?`
    )
    .get(sha256)
  const name = row?.["name"]
  return typeof row?.["sender"] === "string"
    ? shownAs(row["sender"], typeof name === "string" ? name : null)
    : undefined
}

/** A Messages document: fenced as `message`, its sender and date as the block's own fields. */
function messageEntry(
  db: DatabaseSync,
  doc: Doc,
  tag: string,
  view?: EntryView
): PackBlock {
  const sender = messageSender(db, doc.sha256)
  const [from] = peopleFor(view, sender === undefined ? [] : [sender])
  return {
    tag,
    label: doc.source,
    block: fence(
      toMaterial(doc.body, {
        source: "message",
        date: doc.when,
        ...(from === undefined ? {} : { from }),
      })
    ),
  }
}

/** Every indexed document came from a connector, so it was written by someone else: fenced. */
function entryFor(
  db: DatabaseSync,
  doc: Doc,
  tag: string,
  view?: EntryView
): PackBlock {
  if (doc.source === MESSAGES_SOURCE) return messageEntry(db, doc, tag, view)
  const source = doc.attachmentOf === undefined ? "mail" : "attachment"
  const signals = mailSignalNotes(db, doc.sha256)
  return {
    tag,
    label: doc.source,
    block: fence(toMaterial(memberBody(db, doc, view), { source })),
    ...(signals.length === 0 ? {} : { signals }),
  }
}

const entryTokens = (entry: PackBlock, charsPerToken: number): number =>
  estimateTokens(
    plainContent(blockParts(entry), ESTIMATE_BOUNDARY),
    charsPerToken
  )

function memberOf(
  entry: PackBlock,
  sha256: string,
  edge: MemberEdge,
  tokens: number
): PackMember {
  return {
    tag: entry.tag,
    sha256,
    edge,
    tokens,
    injectionSuspected: entry.block.injectionSuspected,
    injectionReasons: [...entry.block.reasons],
  }
}

/**
 * One indexed document as a pack entry under `tag`, with its estimated tokens: what `buildAskPack`
 * adds for a search hit outside the seed's thread.
 */
export function packEntry(
  db: DatabaseSync,
  sha256: string,
  tag: string,
  charsPerToken: number,
  timezone: string,
  /** For a reader outside the Mac, what it may have of the document (ADR 0023). */
  view?: EntryView
): { entry: PackBlock; member: PackMember } {
  const row = db
    .prepare(`${SELECT_DOC} WHERE ${LIVE_DOCUMENT_PREDICATE} AND d.sha256 = ?`)
    .get(sha256)
  if (row === undefined) throw new Error("a pack entry is not in the index")
  const doc = toDoc(row, timezone)
  const shown = view?.item({ title: doc.title, text: doc.body })
  const entry = entryFor(
    db,
    view === undefined || shown === undefined
      ? doc
      : {
          ...doc,
          title: shown.title,
          body: shown.text,
          when: view.when ? doc.when : "",
        },
    tag,
    view
  )
  const tokens = entryTokens(entry, charsPerToken)
  return { entry, member: memberOf(entry, sha256, "seed", tokens) }
}

const byDateThenSha = (a: Doc, b: Doc): number =>
  a.occurredAt < b.occurredAt
    ? -1
    : a.occurredAt > b.occurredAt
      ? 1
      : a.sha256 < b.sha256
        ? -1
        : 1

/** Rank: edge kind (reply, thread, attachment), then newest first. */
function byRank(a: Neighbour, b: Neighbour): number {
  const edge = EDGE_RANK[a.edge] - EDGE_RANK[b.edge]
  if (edge !== 0) return edge
  return -byDateThenSha(a.doc, b.doc)
}

/**
 * Build the context pack for one request from the seed document and its header edges. Members that
 * do not fit the remaining budget are dropped whole, never truncated. If the seed alone does not
 * fit, nothing is built or stored and a refusal is returned. Never calls the model.
 */
export function assembleContext(
  db: DatabaseSync,
  args: AssembleArgs,
  options: AssembleOptions
): Promise<ContextPack | ContextRefusal> {
  const charsPerToken = options.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN
  const row = db
    .prepare(`${SELECT_DOC} WHERE ${LIVE_DOCUMENT_PREDICATE} AND d.sha256 = ?`)
    .get(args.seed)
  if (row === undefined)
    return Promise.reject(new Error("context seed is not in the index"))
  const seed = toDoc(row, options.timezone)

  const neighbours = walk(db, seed, options.timezone).sort(byRank)

  // Each block is estimated with the widest tag any member could get, so the real text never
  // estimates above the sum. The sum of rounded-up parts is never below the whole's estimate.
  const widestTag = `[M${neighbours.length + 1}]`
  const legendTokens = estimateTokens(COMPACTION_LEGEND, charsPerToken)
  const block = (doc: Doc, edge: MemberEdge): Chosen => {
    const entry = entryFor(db, doc, widestTag)
    return { doc, edge, entry, tokens: entryTokens(entry, charsPerToken) }
  }

  const seedBlock = block(seed, "seed")
  const seedTokens = legendTokens + seedBlock.tokens
  if (seedTokens > args.budgetTokens) {
    return Promise.resolve({
      refused: true,
      reason: "seed_too_large",
      seedTokens,
      budgetTokens: args.budgetTokens,
    })
  }

  let used = seedTokens
  const chosen = [seedBlock]
  for (const { doc, edge } of neighbours) {
    const next = block(doc, edge)
    if (used + next.tokens > args.budgetTokens) continue
    used += next.tokens
    chosen.push(next)
  }

  chosen.sort((a, b) => byDateThenSha(a.doc, b.doc))
  const blocks: PackBlock[] = []
  const members: PackMember[] = []
  for (const [i, { doc, edge, entry, tokens }] of chosen.entries()) {
    const tagged = { ...entry, tag: `[M${i + 1}]` }
    blocks.push(tagged)
    members.push(memberOf(tagged, doc.sha256, edge, tokens))
  }
  const packHash = createHash("sha256")
    .update(packText({ blocks }))
    .digest("hex")
  const pack: ContextPack = {
    id: packIdFor(packHash),
    blocks,
    members,
    tokenCount: estimateTokens(
      plainContent(packParts({ blocks }), ESTIMATE_BOUNDARY),
      charsPerToken
    ),
    droppedMembers: neighbours.length + 1 - chosen.length,
    packHash,
  }
  if (options.store === false) return Promise.resolve(pack)
  return storeContextPack(db, pack).then(() => pack)
}
