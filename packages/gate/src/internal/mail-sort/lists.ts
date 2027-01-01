import type { DatabaseSync } from "node:sqlite"
import { plainName, validateGateMailSortList } from "@eido/schemas"
import type {
  GateMailSortList,
  GateMailSortListSaved,
  Intent,
} from "@eido/schemas"
import { append } from "../audit"
import { canonicalize, hashCanonicalString, payloadHash } from "../canonical"
import { intentBindings } from "../connectors"
import { changeProblem, unseenProblem } from "./change"

// The lists of messages that an `email.sort` names by hash. A list is stored as canonical JSON
// under its own SHA-256, the hash the owner signs, and is hashed again on every use: a row that
// was changed is no list at all.

export type SortIntent = Extract<Intent, { kind: "email.sort" }>
export type SortMessage = GateMailSortList["groups"][number]["messages"][number]

/** The most messages one batch covers. */
export const MAX_MESSAGES = 20_000

/** Why a list cannot be stored, beyond its schema; undefined when it can. */
export function listProblem(list: GateMailSortList): string | undefined {
  const ids = new Set<string>()
  for (const [index, group] of list.groups.entries())
    for (const message of group.messages) {
      if (ids.has(message.id))
        return `$.groups[${String(index)}]: names a message twice`
      if (message.from !== message.from.toLowerCase())
        return `$.groups[${String(index)}]: a sender is not in lower case`
      ids.add(message.id)
    }
  return ids.size > MAX_MESSAGES
    ? `$.groups: more than ${String(MAX_MESSAGES)} messages`
    : undefined
}

/** Whether an enabled, pinned connector of this name can sort mail. */
export function sorts(db: DatabaseSync, connector: string): boolean {
  return intentBindings(db, "email.sort").some(
    (binding) => binding.connector === connector
  )
}

const countOf = (list: GateMailSortList) =>
  list.groups.reduce((sum, group) => sum + group.messages.length, 0)

/** Lists that no batch names yet; core saves one a moment before it proposes the batch. */
const KEPT_UNNAMED = 8

// A payload that is no JSON any more keeps no list; it could not run either.
const UNNAMED = `sha256 NOT IN (
  SELECT needed.sha256 FROM (
    SELECT CASE WHEN json_valid(i.payload_json)
                THEN json_extract(i.payload_json, '$.args.listSha256') END AS sha256
    FROM intents i LEFT JOIN mail_sort_runs r ON r.intent_id = i.id
    WHERE i.kind = 'email.sort'
      AND CASE WHEN r.intent_id IS NULL
               THEN i.state IN ('proposed', 'pending', 'approved')
               ELSE r.counts_json IS NULL END
  ) needed WHERE needed.sha256 IS NOT NULL)`

/** Drops the lists saved up to `until` that no waiting, running or undoable batch names. */
export function dropLists(db: DatabaseSync, until: Date): void {
  db.prepare(
    `DELETE FROM mail_sort_lists WHERE saved_at <= ? AND ${UNNAMED}`
  ).run(until.toISOString())
}

/**
 * Stores a checked list; the same list again is the same row, kept as if it were new. A list can be
 * 5 MiB, so only the newest few that no batch names stay.
 */
export function saveList(
  db: DatabaseSync,
  list: GateMailSortList,
  now: Date
): GateMailSortListSaved {
  const json = canonicalize(list)
  const listSha256 = hashCanonicalString(json)
  db.prepare(
    `INSERT INTO mail_sort_lists (sha256, list_json, saved_at) VALUES (?, ?, ?)
     ON CONFLICT (sha256) DO UPDATE SET list_json = excluded.list_json, saved_at = excluded.saved_at`
  ).run(listSha256, json, now.toISOString())
  db.prepare(
    `DELETE FROM mail_sort_lists WHERE sha256 IN (
       SELECT sha256 FROM mail_sort_lists WHERE ${UNNAMED}
       ORDER BY saved_at DESC, rowid DESC LIMIT -1 OFFSET ?)`
  ).run(KEPT_UNNAMED)
  const count = countOf(list)
  append(db, {
    actor: "data-plane",
    action: "mail.sort.list_saved",
    target: list.connector,
    detailHash: payloadHash({ list_sha256: listSha256, count }),
  })
  return { listSha256, count }
}

/** The stored text, when it still is what its hash says. */
function intactJson(db: DatabaseSync, sha256: string): string | undefined {
  const json = db
    .prepare("SELECT list_json FROM mail_sort_lists WHERE sha256 = ?")
    .get(sha256)?.["list_json"]
  return typeof json === "string" && hashCanonicalString(json) === sha256
    ? json
    : undefined
}

export function listIntact(db: DatabaseSync, sha256: string): boolean {
  return intactJson(db, sha256) !== undefined
}

/** The list with this hash, or undefined when there is none or its row was changed. */
export function readList(
  db: DatabaseSync,
  sha256: string
): GateMailSortList | undefined {
  const json = intactJson(db, sha256)
  if (json === undefined) return undefined
  const checked = validateGateMailSortList(JSON.parse(json))
  return checked.ok ? checked.value : undefined
}

/** Why an `email.sort` cannot be proposed: its changes, or it does not say what its list says. */
export function sortProblem(
  db: DatabaseSync,
  intent: SortIntent
): string | undefined {
  const list = readList(db, intent.args.listSha256)
  return list === undefined
    ? "$.args.listSha256: no such list"
    : listMismatch(intent, list)
}

/** What of an `email.sort` is not allowed, or not what this list says. */
export function listMismatch(
  intent: SortIntent,
  list: GateMailSortList
): string | undefined {
  const { args } = intent
  const names = new Set<string>()
  for (const [index, { name, change }] of args.groups.entries()) {
    const at = `$.args.groups[${String(index)}]`
    const plain = plainName(name)
    const unseen = names.has(plain)
      ? "is the name of two groups"
      : unseenProblem(name)
    if (unseen !== undefined) return `${at}.name: ${unseen}`
    names.add(plain)
    const problem = changeProblem(change)
    if (problem !== undefined) return `${at}.change.${problem}`
  }
  if (list.connector !== intent.connector)
    return "$.connector: the list is of another connector"
  if (
    list.groups.length !== args.groups.length ||
    list.groups.some(
      (group, index) => group.messages.length !== args.groups[index]?.count
    )
  )
    return "$.args.groups: not the groups of the list"
  return countOf(list) === args.count
    ? undefined
    : "$.args.count: not the number of messages on the list"
}

export type GroupSenders = {
  /** All of them, those with the most messages first. */
  senders: { address: string; count: number }[]
  /** How many of its messages were starred when the list was made. */
  starred: number
}

type Summary = {
  groups: GroupSenders[]
  /** Each sender of the whole list, once. */
  addresses: string[]
}

const KEPT_SUMMARIES = 8
const summaries = new Map<string, Summary>()

/**
 * What is known of a list's senders. Undefined when there is no intact list. Kept in memory by hash,
 * since a page asks for it every second while a batch runs, and the access rules before every chunk.
 */
function summaryOf(db: DatabaseSync, sha256: string): Summary | undefined {
  const kept = summaries.get(sha256)
  if (kept !== undefined) return kept
  const list = readList(db, sha256)
  if (list === undefined) return undefined
  const groups = list.groups.map((group) => {
    const counts = new Map<string, number>()
    for (const { from } of group.messages)
      counts.set(from, (counts.get(from) ?? 0) + 1)
    const senders = [...counts]
      .map(([address, count]) => ({ address, count }))
      .sort((a, b) => b.count - a.count || (a.address < b.address ? -1 : 1))
    return {
      senders,
      starred: group.messages.filter((message) => message.starred).length,
    }
  })
  const summary = {
    groups,
    addresses: [
      ...new Set(
        groups.flatMap(({ senders }) => senders.map(({ address }) => address))
      ),
    ],
  }
  const [oldest] = summaries.keys()
  if (summaries.size >= KEPT_SUMMARIES && oldest !== undefined)
    summaries.delete(oldest)
  summaries.set(sha256, summary)
  return summary
}

/** Who each group of a list is from, and how much of it is starred. */
export const listSenders = (
  db: DatabaseSync,
  sha256: string
): GroupSenders[] | undefined => summaryOf(db, sha256)?.groups

/** Each sender on a list, once; none when the gate has no intact list. */
export const listAddresses = (
  db: DatabaseSync,
  sha256: string
): readonly string[] => summaryOf(db, sha256)?.addresses ?? []
