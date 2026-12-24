import type { DatabaseSync } from "node:sqlite"
import { GateRequestError, GateUnavailableError } from "@eido/gate"
import type { IntentClient, MailSortClient, ProposeResult } from "@eido/gate"
import type {
  CoreApiCatchUpClearRequest,
  CoreApiCatchUpClearResponse,
  EmailSortIntent,
  GateMailSortList,
} from "@eido/schemas"
import { GMAIL_CONNECTOR } from "../connectors/gmail/routes"
import { CONNECTOR_NAME as PROTON_CONNECTOR } from "../connectors/proton/manifest"
import { DEFAULT_CHARS_PER_TOKEN } from "../inference/budget"
import { emptyContextPack } from "../propose/empty-pack"
import { sameChange } from "./change"
import type { InboxMessage } from "./facts"
import { isLocked } from "./groups"
import type { Group } from "./groups"
import { batches, dropBatch, inboxReads, saveBatch } from "./store"
import type { Batch } from "./store"
import { invalid } from "./types"
import type { CatchUpSource, Outcome } from "./types"

// Turns the groups the owner clears into one `email.sort` per account, and follows each at the gate.
// Core only proposes: the gate keeps the list of messages, the owner signs, and the gate runs it.

/** The most messages one approval covers. */
export const MAX_MESSAGES = 20_000
/** How long the gate keeps a finished batch, so that it can be undone. */
const UNDO_DAYS = 30
const DAY_MS = 86_400_000
/** The most document ids a proposal names as its sources. */
const MAX_SOURCES = 200

const CONNECTORS: Readonly<Record<CatchUpSource, string>> = {
  gmail: GMAIL_CONNECTOR,
  proton: PROTON_CONNECTOR,
}

export interface BatchDeps {
  db: DatabaseSync
  gate: Pick<IntentClient, "propose" | "status" | "history">
  lists: MailSortClient
  /** The gate has no way to sort this account's mail until the owner approves its new setup. */
  onSetupNeeded: (source: CatchUpSource, mailbox: string) => void
}

type Changed = Extract<Outcome<never>, { ok: false }>
const CHANGED: Changed = {
  ok: false,
  code: "changed",
  message: "a group is not what it was",
}
const PAUSED: Changed = {
  ok: false,
  code: "connector_paused",
  message: "the mail connector cannot sort mail now",
}
const REFUSED: Changed = {
  ok: false,
  code: "gate_refused",
  message: "the gate refused the batch",
}

/** What one account's part of a clear request is: the list for the gate, and what the owner signs. */
interface Part {
  source: CatchUpSource
  mailbox: string
  list: GateMailSortList
  groups: EmailSortIntent["args"]["groups"]
  count: number
  documents: string[]
}

const toItem = (
  message: InboxMessage,
  id: string
): GateMailSortList["groups"][number]["messages"][number] => ({
  id,
  from: message.sender,
  ...(message.source === "proton" ? { uid: message.seq } : {}),
  ...(message.starred ? { starred: true } : {}),
})

/** The groups of a request as they are now, or why it cannot be proposed. */
function chosen(
  groups: readonly Group[],
  request: CoreApiCatchUpClearRequest
): Outcome<Group[]> {
  const found: Group[] = []
  for (const [index, wanted] of request.groups.entries()) {
    const group = groups.find(({ id }) => id === wanted.id)
    if (group === undefined || !group.on || isLocked(group.id)) return CHANGED
    if (
      group.messages.length !== wanted.count ||
      !sameChange(group.change, wanted.change)
    )
      return CHANGED
    if (found.includes(group))
      return invalid(`groups[${String(index)}].id`, "is named twice")
    found.push(group)
  }
  return { ok: true, body: found }
}

function partsOf(db: DatabaseSync, groups: readonly Group[]): Outcome<Part[]> {
  const parts: Part[] = []
  for (const { source, mailbox, uidValidity } of inboxReads(db)) {
    const part: Part = {
      source,
      mailbox,
      list: { connector: CONNECTORS[source], uidValidity, groups: [] },
      groups: [],
      count: 0,
      documents: [],
    }
    for (const [index, { name, change, messages }] of groups.entries()) {
      const own = messages.filter(
        (message) => message.source === source && message.mailbox === mailbox
      )
      if (own.length === 0) continue
      part.count += own.length
      if (part.count > MAX_MESSAGES)
        return invalid(
          `groups[${String(index)}]`,
          `one approval covers at most ${String(MAX_MESSAGES)} messages of an account`
        )
      part.list.groups.push({
        // A message without an id is in no group that can be cleared (sort.ts).
        messages: own.flatMap((message) =>
          message.id === null ? [] : [toItem(message, message.id)]
        ),
      })
      part.groups.push({ name, count: own.length, change })
      part.documents.push(...own.flatMap(({ mail }) => mail?.sha256 ?? []))
    }
    if (part.count > 0) parts.push(part)
  }
  return parts.length === 0 ? CHANGED : { ok: true, body: parts }
}

/** The batch of this very list and these groups that still waits for the owner, if there is one. */
async function waiting(
  { db, gate }: BatchDeps,
  { source, mailbox }: Part,
  args: string
): Promise<string | undefined> {
  const same = batches(db).find(
    (batch) =>
      batch.source === source &&
      batch.mailbox === mailbox &&
      batch.args === args
  )
  if (same === undefined) return undefined
  try {
    const { state } = await gate.status(same.intentId)
    return state === "pending" ? same.intentId : undefined
  } catch (error) {
    if (error instanceof GateRequestError) return undefined
    throw error
  }
}

async function proposePart(
  deps: BatchDeps,
  part: Part,
  now: Date
): Promise<Outcome<string>> {
  const { db, gate, lists } = deps
  const { source, mailbox, count, groups } = part
  let result: ProposeResult
  let args: EmailSortIntent["args"]
  try {
    const saved = await lists.saveList(part.list)
    if (saved.count !== count) return REFUSED
    args = { listSha256: saved.listSha256, count, groups }
    const known = await waiting(deps, part, JSON.stringify(args))
    if (known !== undefined) return { ok: true, body: known }
    const pack = await emptyContextPack(db, DEFAULT_CHARS_PER_TOKEN)
    result = await gate.propose({
      intent: { kind: "email.sort", connector: CONNECTORS[source], args },
      origin: "reactive",
      // The kind always waits for the owner; the flag says the same from core's side.
      sensitivity: "sensitive",
      sources: {
        contextPackId: pack.id,
        documentIds: part.documents.slice(0, MAX_SOURCES),
      },
    })
  } catch (error) {
    if (!(error instanceof GateRequestError)) throw error
    // The gate takes no list for a connector whose approved setup cannot sort.
    if (error.status !== 409) return REFUSED
    deps.onSetupNeeded(source, mailbox)
    return PAUSED
  }
  if (result.state === "rejected") {
    if (result.reason === "no_operation" || result.reason === "no_writer")
      deps.onSetupNeeded(source, mailbox)
    else if (result.reason !== "connector_disabled") return REFUSED
    return PAUSED
  }
  await saveBatch(db, {
    intentId: result.id,
    source,
    mailbox,
    args: JSON.stringify(args),
    proposedAt: now.toISOString(),
    state: result.state,
    seen: null,
    endedAt: null,
  })
  return { ok: true, body: result.id }
}

/**
 * Proposes the groups of a request, one intent per account. When the second account fails, the first
 * is already waiting for the owner, so that one is the answer: its mail is no reason to lose.
 */
export async function clearGroups(
  deps: BatchDeps,
  groups: readonly Group[],
  request: CoreApiCatchUpClearRequest,
  now: Date
): Promise<Outcome<CoreApiCatchUpClearResponse>> {
  const wanted = chosen(groups, request)
  if (!wanted.ok) return wanted
  const parts = partsOf(deps.db, wanted.body)
  if (!parts.ok) return parts
  const intents: CoreApiCatchUpClearResponse["intents"] = []
  for (const part of parts.body) {
    let proposed: Outcome<string>
    try {
      proposed = await proposePart(deps, part, now)
    } catch (error) {
      if (intents.length > 0 && error instanceof GateUnavailableError) break
      throw error
    }
    if (proposed.ok)
      intents.push({
        intentId: proposed.body,
        account: part.mailbox,
        count: part.count,
      })
    else if (intents.length === 0) return proposed
  }
  return { ok: true, body: { intents } }
}

/** What the gate says of a batch now, or undefined when it no longer keeps it. */
async function askGate(
  { gate }: Pick<BatchDeps, "gate">,
  { intentId }: Batch
): Promise<Pick<Batch, "state" | "seen"> | undefined> {
  try {
    const { state } = await gate.status(intentId)
    // An undo leaves the state at executed and adds to the history.
    const seen =
      state === "executed"
        ? JSON.stringify((await gate.history(intentId)).at(-1) ?? null)
        : null
    return { state, seen }
  } catch (error) {
    if (error instanceof GateRequestError && error.status === 404)
      return undefined
    throw error
  }
}

/**
 * Asks the gate about the batches it may still know, or only about those that have not ended. True
 * when one ended or was undone since, so the inbox is not what was last read.
 */
export async function followBatches(
  deps: Pick<BatchDeps, "db" | "gate">,
  only: "open" | "all",
  now: Date
): Promise<boolean> {
  const { db } = deps
  let changed = false
  for (const batch of batches(db)) {
    if (batch.endedAt !== null) {
      if (now.getTime() - Date.parse(batch.endedAt) > UNDO_DAYS * DAY_MS) {
        await dropBatch(db, batch.intentId)
        continue
      }
      if (only === "open") continue
    }
    const found = await askGate(deps, batch)
    if (
      found === undefined ||
      found.state === "rejected" ||
      found.state === "failed"
    ) {
      await dropBatch(db, batch.intentId)
      // A batch that failed half way is one the mailbox was changed by.
      changed ||= found?.state === "failed"
      continue
    }
    if (found.state === batch.state && found.seen === batch.seen) continue
    changed ||= found.state === "executed"
    await saveBatch(db, {
      ...batch,
      ...found,
      endedAt:
        batch.endedAt ??
        (found.state === "executed" ? now.toISOString() : null),
    })
  }
  return changed
}
