import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import type { IntentClient, ProposeResult } from "@eido/gate"
import {
  validateCoreApiMailList,
  validateCoreApiMailThread,
} from "@eido/schemas"
import type {
  CoreApiError,
  CoreApiMailArchiveResponse,
  CoreApiMailCount,
  CoreApiMailList,
  CoreApiMailSenderRequest,
  CoreApiMailSenderResponse,
  CoreApiMailThread,
  EmailArchiveIntent,
  EmailTrashIntent,
  PasswordTidyResponse,
} from "@eido/schemas"
import { GMAIL_CONNECTOR } from "../connectors/gmail/routes"
import { ownerAddresses } from "../connectors/mail/sent"
import { DEFAULT_CHARS_PER_TOKEN } from "../inference/budget"
import { archiveBatch } from "../mail/archive"
import { parseMailFilter } from "../mail/filter"
import { mailList } from "../mail/list"
import type { MailOwner } from "../mail/list"
import { senderKey, setSenderMark } from "../mail/marks"
import { mailThread } from "../mail/view"
import { owedThreads } from "../prepared/thread"
import { emptyContextPack } from "../propose/empty-pack"
import { liveIntents } from "./reply-draft-live"

// The Mail page's routes (#1425). The list, the count and the thread read only what is indexed. A
// mark changes only core's own data; an archive is a proposal that waits for the owner.

export const MAIL_PATH = "/mail"
export const MAIL_COUNT_PATH = "/mail/count"
export const MAIL_THREAD_PATH = "/mail/thread"
export const MAIL_SENDERS_PATH = "/mail/senders"
export const MAIL_ARCHIVE_PATH = "/mail/archive"

export interface MailDeps {
  db: DatabaseSync
  /** The owner's addresses and the senders the replies configuration leaves out. */
  owner: () => MailOwner
  /** `status` says which threads have a live intent; `propose` stores an archive. */
  gate: Pick<IntentClient, "propose" | "status">
  /** The longest the list waits for the gate, for all threads together. */
  liveWaitMs?: number
}

type Failure = {
  ok: false
  code: CoreApiError["error"]["code"]
  message: string
  fields?: { field: string; message: string }[]
}
export type Result<T> = { ok: true; body: T } | Failure

const invalid = (fields: { field: string; message: string }[]): Failure => ({
  ok: false,
  code: "invalid",
  message: "invalid input",
  fields,
})

/** What is sent must match its schema; the message names paths only, never a value. */
function checked<T>(
  result: { ok: true; value: T } | { ok: false; errors: string[] },
  what: string
): T {
  if (result.ok) return result.value
  throw new Error(`${what} validation failed`)
}

export async function mailListRoute(
  deps: MailDeps,
  params: URLSearchParams,
  now: Date,
  timezone: string
): Promise<Result<CoreApiMailList>> {
  const parsed = parseMailFilter(params, now, timezone)
  if (!parsed.ok) return invalid(parsed.fields)
  const { list, replyKeys } = mailList(
    deps.db,
    parsed.filter,
    deps.owner(),
    now,
    timezone
  )
  const live = await liveIntents(deps.db, deps.gate, replyKeys, deps.liveWaitMs)
  const needsReply = list.needsReply.map((row, index) => {
    const status = live.get(replyKeys[index] ?? "")
    return status === undefined
      ? row
      : {
          ...row,
          live: {
            intentId: status.id,
            kind: status.kind,
            tier: status.tier,
            state: status.state,
          },
        }
  })
  return {
    ok: true,
    body: checked(
      validateCoreApiMailList({ ...list, needsReply }),
      "mail list"
    ),
  }
}

export const mailCountRoute = (
  db: DatabaseSync,
  now: Date
): CoreApiMailCount => ({ needsReply: owedThreads(db, now).length })

export function mailThreadRoute(
  deps: MailDeps,
  params: URLSearchParams
): Result<CoreApiMailThread> {
  const doc = params.get("doc") ?? ""
  if (!/^[0-9a-f]{64}$/.test(doc))
    return invalid([
      { field: "doc", message: "must be 64 lowercase hex characters" },
    ])
  const thread = mailThread(deps.db, doc, deps.owner().addresses)
  if (thread === undefined)
    return { ok: false, code: "not_found", message: "no such message" }
  return {
    ok: true,
    body: checked(validateCoreApiMailThread(thread), "mail thread"),
  }
}

export async function mailSendersRoute(
  deps: MailDeps,
  request: CoreApiMailSenderRequest,
  now: Date
): Promise<Result<CoreApiMailSenderResponse>> {
  const address = senderKey(request.address)
  const { notImportant } = request
  if (address === "")
    return invalid([{ field: "address", message: "must not be blank" }])
  if (
    notImportant &&
    ownerAddresses(deps.db, deps.owner().addresses).has(address)
  )
    return invalid([{ field: "address", message: "is one of your own" }])
  const dismissed = await setSenderMark(deps.db, address, notImportant, now)
  return { ok: true, body: { address, notImportant, dismissed } }
}

/** One `email.archive` for the sender's newest inbox mail. Core names the messages, not the caller. */
export async function mailArchiveRoute(
  deps: MailDeps,
  address: string
): Promise<Result<CoreApiMailArchiveResponse>> {
  const own = ownerAddresses(deps.db, deps.owner().addresses)
  const { messages, left } = own.has(senderKey(address))
    ? { messages: [], left: 0 }
    : archiveBatch(deps.db, address)
  if (messages.length === 0)
    return {
      ok: false,
      code: "not_found",
      message: "nothing of this sender to archive",
    }
  const proposed = await proposeForMail(
    deps,
    {
      kind: "email.archive",
      args: { messageIds: messages.map(({ messageId }) => messageId) },
      connector: GMAIL_CONNECTOR,
    },
    messages.map(({ sha256 }) => sha256)
  )
  return proposed.ok
    ? { ok: true, body: { ...proposed.body, covered: messages.length, left } }
    : proposed
}

/** One proposal about mail core named. The gate holds it until the owner approves it. */
export async function proposeForMail(
  deps: Pick<MailDeps, "db"> & { gate: Pick<IntentClient, "propose"> },
  intent: EmailArchiveIntent | EmailTrashIntent,
  documentIds: string[]
): Promise<Result<PasswordTidyResponse>> {
  const refused: Failure = {
    ok: false,
    code: "gate_refused",
    message: "the gate refused the proposal",
  }
  const pack = await emptyContextPack(deps.db, DEFAULT_CHARS_PER_TOKEN)
  let proposed: ProposeResult
  try {
    proposed = await deps.gate.propose({
      intent,
      origin: "reactive",
      // An archive can run on the auto tier. The gate raises that to approval for a sensitive
      // proposal, so the owner signs each one, as for POST /intents.
      sensitivity: "sensitive",
      sources: { contextPackId: pack.id, documentIds },
    })
  } catch (error) {
    if (error instanceof GateRequestError) return refused
    throw error
  }
  if (proposed.state === "rejected")
    return proposed.reason === "connector_disabled"
      ? {
          ok: false,
          code: "connector_paused",
          message: "the mail connector is paused",
        }
      : refused
  return {
    ok: true,
    body: {
      intentId: proposed.id,
      tier: proposed.tier,
      state: proposed.state,
    },
  }
}
