import type { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import MailComposer from "nodemailer/lib/mail-composer"
import { simpleParser } from "mailparser"
import { validateIntent } from "@eido/schemas"
import {
  GMAIL_CONNECTOR,
  GMAIL_HOST,
  GMAIL_SEND_PATH,
  GMAIL_WRITERS,
} from "./gmail-writers"
import type { Seen } from "./health/seen"
import type { ConnectorProbe } from "./connector-connect"
import type { ConversationCheck } from "./conversation"
import { recordConnectorAccountEmail } from "./connector-health"
import { nextLocalMidnight, takeDailyRequest } from "./connector-quota"
import { getPinnedManifest } from "./connectors"
import {
  MAX_INLINE_WAIT_MS,
  MAX_WRITE_RETRIES,
  isRateLimited,
  parseRetryAfter,
  retryDelayMs,
} from "./google-rest"
import { WriteRefusedError } from "./executor"
import type { UpstreamResult, WriteRequest, WriteTransport } from "./executor"
import { readsAsWritten } from "./mail-read-back"
import {
  neverConnected,
  NothingSentError,
  sendOutcomeUnknown,
  sentFromApproved,
  threadHeaders,
} from "./mail-send"
import { mailSummary } from "./mail-summary"
import type { MailSummary } from "./mail-summary"
import { withAsciiDomain } from "./recipients"
import { NOT_AS_WRITTEN_REASON } from "./settled-reasons"
import { authorizedCall } from "./vault/authorized-call"
import { connectorRevocationDeps, refreshGoogleToken } from "./oauth-refresh"
import { ConnectorDisabledError, GrantRevokedError } from "./vault/revocation"
import type { Vault } from "./vault/vault"

// The gate's Gmail write transport. It sends the executor's already-validated writes with the
// compose client's (gmail.modify) credential. Before a reversible label change (mark read, label,
// archive) it reads each message's labels, which batchModify's empty answer cannot give (#223),
// and reports them in the result so the writer can build the undo.

/** Pinned shapes of the reads of one message and of a thread. */
export const GMAIL_MESSAGE_PATH = "/gmail/v1/users/me/messages/{id}"
const THREAD_PATH = "/gmail/v1/users/me/threads/{id}"
type GmailItemPath = typeof GMAIL_MESSAGE_PATH | typeof THREAD_PATH
const PROFILE_PATH_PATTERN = "/gmail/v1/users/me/profile"
const UNREAD = "UNREAD"

export type GmailCallOptions = {
  db: DatabaseSync
  vault: Vault
  fetch?: typeof fetch
  clientId?: string
  /** Keeps whether Google ends the sign-in by itself. */
  seen?: Pick<Seen, "googleEnds"> | undefined
  /** Clock, random source and wait for the daily budget and rate-limit retries; tests set them. */
  now?: () => number
  random?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Told of each change Gmail took. */
  onChanged?: () => void
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

type Options = GmailCallOptions

/** A Gmail call that did not end well, with what the caller needs to tell a pause from a refusal. */
export class GmailCallError extends Error {
  override readonly name = "GmailCallError"
  /** The HTTP status, or undefined when the connector's daily budget kept the call here. */
  readonly status: number | undefined
  /** Gmail or the budget asked for a pause. */
  readonly rateLimited: boolean
  /** How long that pause is, when known. */
  readonly retryAfterMs: number | undefined
  // Plain fields, not parameter properties: Node runs this file with type stripping only.
  constructor(
    message: string,
    status: number | undefined,
    pause?: { retryAfterMs: number | undefined }
  ) {
    super(message)
    this.status = status
    this.rateLimited = pause !== undefined
    this.retryAfterMs = pause?.retryAfterMs
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** A Gmail route as the manifest pins it: on a read, or on the write that runs an intent kind. */
export type GmailRoute = { pathPattern: string } & (
  { method: "GET" } | { method: "POST"; intentKind: string }
)

/**
 * The URL of a route the connector's pinned manifest declares, with `id` in its `{id}`. An unpinned
 * or disabled connector has no route: undefined.
 */
export function pinnedGmailUrl(
  db: DatabaseSync,
  connector: string,
  wanted: GmailRoute,
  id = ""
): string | undefined {
  const manifest = getPinnedManifest(db, connector)
  const pinned = (manifest?.operations ?? []).some(
    (operation) =>
      (wanted.method === "GET"
        ? operation.effect === "read"
        : operation.effect === "write" &&
          operation.intentKind === wanted.intentKind) &&
      (operation.routes ?? []).some(
        (route) =>
          route.host === GMAIL_HOST &&
          route.method === wanted.method &&
          route.pathPattern === wanted.pathPattern
      )
  )
  const hostAllowed = (manifest?.egress.hosts ?? []).some(
    (entry) =>
      entry.host === GMAIL_HOST &&
      entry.methods.some((method) => method === wanted.method) &&
      entry.pathPrefixes.some((prefix) => wanted.pathPattern.startsWith(prefix))
  )
  return pinned && hostAllowed
    ? `https://${GMAIL_HOST}${wanted.pathPattern.replace("{id}", encodeURIComponent(id))}`
    : undefined
}

/**
 * The read URL of a message or thread, built from a route the connector's pinned manifest declares on a read
 * operation. Never from the request: an unpinned or disabled connector has no route and fails.
 */
function itemReadUrl(
  db: DatabaseSync,
  connector: string,
  pattern: GmailItemPath,
  id: string,
  format: "minimal" | "raw" | "metadata" = "minimal"
): string {
  const url = pinnedGmailUrl(
    db,
    connector,
    { method: "GET", pathPattern: pattern },
    id
  )
  if (url === undefined) throw new Error("unpinned message read route")
  return `${url}?format=${format}`
}

function profileReadUrl(db: DatabaseSync, connector: string): string {
  const url = pinnedGmailUrl(db, connector, {
    method: "GET",
    pathPattern: PROFILE_PATH_PATTERN,
  })
  if (url === undefined) throw new Error("unpinned Gmail profile route")
  return url
}

/**
 * One Gmail call with the compose client. Every call to Google, a retry or a failed one included,
 * takes one request from the connector's daily budget; an empty budget stops the call, with no
 * retry. A rate limit (429, or a 403 with a rate-limit reason) is retried up to MAX_WRITE_RETRIES
 * times after the longer of `Retry-After` and an exponential wait, and a wait over MAX_INLINE_WAIT_MS
 * fails the call instead of holding the executor. A 5xx is not retried: a send that reached Gmail
 * before it failed would go out twice. For the same reason a send (`sends`) that ends in a 5xx, or
 * whose connection broke once it was open, is an unknown outcome and not a failure.
 */
export async function gmailCall(
  options: GmailCallOptions,
  url: string,
  connector: string,
  init: { method: string; body?: string; sends?: boolean; signal?: AbortSignal }
): Promise<Response> {
  const send = options.fetch ?? fetch
  const now = options.now ?? Date.now
  for (let retry = 0; ; retry += 1) {
    const response = await authorizedCall({
      connector,
      client: "write",
      ...connectorRevocationDeps(options.db, options.vault, "gate"),
      refresh: (refreshToken) =>
        refreshGoogleToken(
          {
            vault: options.vault,
            connector,
            client: "write",
            clientId: options.clientId,
            seen: options.seen,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            ...(init.signal === undefined ? {} : { signal: init.signal }),
          },
          refreshToken
        ),
      call: async (token) => {
        if (!takeDailyRequest(options.db, connector, now()))
          throw new GmailCallError(
            `${connector} daily request budget spent`,
            undefined,
            { retryAfterMs: nextLocalMidnight(now()) - now() }
          )
        const upstream = await send(url, {
          method: init.method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(init.body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(init.body === undefined ? {} : { body: init.body }),
          redirect: "manual",
          ...(init.signal === undefined ? {} : { signal: init.signal }),
        }).catch((error: unknown) => {
          throw init.sends === true && !neverConnected(error)
            ? sendOutcomeUnknown("the connection to Gmail broke during a send")
            : error
        })
        if (upstream.status === 401)
          void upstream.body?.cancel().catch(() => undefined)
        return upstream
      },
    })
    if (response.ok) {
      if (init.method !== "GET") options.onChanged?.()
      return response
    }
    const body = response.status === 403 ? await response.text() : ""
    void response.body?.cancel().catch(() => undefined)
    const limited = isRateLimited(response.status, body)
    const retryAfterMs = parseRetryAfter(
      response.headers.get("retry-after"),
      now()
    )
    if (limited && retry < MAX_WRITE_RETRIES) {
      const wait = retryDelayMs(
        retry + 1,
        retryAfterMs,
        options.random ?? Math.random
      )
      if (wait <= MAX_INLINE_WAIT_MS) {
        await (options.sleep ?? sleep)(wait)
        continue
      }
    }
    if (init.sends === true && response.status >= 500)
      throw sendOutcomeUnknown(
        `gmail send ended with ${String(response.status)}`
      )
    throw new GmailCallError(
      `gmail ${init.method} failed with ${response.status}`,
      response.status,
      limited ? { retryAfterMs } : undefined
    )
  }
}

/** Messages asked about at once, so a long list neither waits for each nor floods Gmail. */
const SUMMARY_BATCH = 10
const SUMMARY_HEADERS = ["Subject", "From", "Date"]

/** The headers in a metadata answer, by lower-case name. */
function headersIn(message: unknown): Map<string, string> {
  const payload = isRecord(message) ? message["payload"] : undefined
  const list = isRecord(payload) ? payload["headers"] : undefined
  if (!Array.isArray(list)) throw new Error("unreadable message headers")
  const found = new Map<string, string>()
  for (const entry of list as unknown[])
    if (
      isRecord(entry) &&
      typeof entry["name"] === "string" &&
      typeof entry["value"] === "string"
    )
      found.set(entry["name"].toLowerCase(), entry["value"])
  return found
}

/**
 * Subject, sender and date of each message, by id, for the owner to see what a change is about.
 * Only headers are read, through the pinned messages.get route. One Gmail does not have is left out.
 */
export async function gmailSummaries(
  options: Options,
  messageIds: readonly string[]
): Promise<Map<string, MailSummary>> {
  const found = new Map<string, MailSummary>()
  const query = SUMMARY_HEADERS.map((name) => `&metadataHeaders=${name}`).join(
    ""
  )
  const read = async (id: string) => {
    const url = itemReadUrl(
      options.db,
      GMAIL_CONNECTOR,
      GMAIL_MESSAGE_PATH,
      id,
      "metadata"
    )
    let response: Response
    try {
      response = await gmailCall(options, `${url}${query}`, GMAIL_CONNECTOR, {
        method: "GET",
      })
    } catch (error) {
      if (error instanceof GmailCallError && error.status === 404) return
      throw error
    }
    const headers = headersIn(await response.json())
    found.set(
      id,
      mailSummary({
        subject: headers.get("subject"),
        from: headers.get("from"),
        date: headers.get("date"),
      })
    )
  }
  for (let at = 0; at < messageIds.length; at += SUMMARY_BATCH)
    await Promise.all(messageIds.slice(at, at + SUMMARY_BATCH).map(read))
  return found
}

/** Each message's labels before the write, read through the pinned messages.get route. */
async function labelsBefore(
  options: Options,
  connector: string,
  messageIds: readonly string[]
): Promise<Record<string, string[]>> {
  const prior: Record<string, string[]> = {}
  for (const id of messageIds) {
    const response = await gmailCall(
      options,
      itemReadUrl(options.db, connector, GMAIL_MESSAGE_PATH, id),
      connector,
      { method: "GET" }
    )
    const message: unknown = await response.json()
    const labels = isRecord(message) ? message["labelIds"] : undefined
    // A message with no labels has no labelIds field; anything else must be a label list.
    if (
      labels !== undefined &&
      (!Array.isArray(labels) ||
        !labels.every((label) => typeof label === "string"))
    )
      throw new Error("unreadable message labels")
    prior[id] = labels ?? []
  }
  return prior
}

/** The message ids of a Gmail write, re-derived from the exact request the executor approved. */
async function requestedIds(request: WriteRequest): Promise<string[]> {
  const writer = GMAIL_WRITERS.find(
    (candidate) => candidate.kind === request.intentKind
  )
  if (writer === undefined)
    throw new Error("no Gmail write adapter for this intent kind")
  const intent = await writer.intentFromRequest(
    {
      method: request.method,
      url: request.url,
      body: JSON.parse(request.body),
    },
    request.connector
  )
  const args = isRecord(intent) ? intent["args"] : undefined
  const ids = isRecord(args) ? args["messageIds"] : undefined
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
    throw new Error("not a Gmail batchModify request")
  return ids
}

/** Gmail's answer to a send. It took the message, so an answer with no id is an unknown outcome. */
async function sentAnswer(response: Response): Promise<{ id: string }> {
  const result: unknown = await response.json().catch(() => undefined)
  if (!isRecord(result) || typeof result["id"] !== "string")
    throw sendOutcomeUnknown("Gmail's answer has no message id")
  return { id: result["id"] }
}

async function sendMail(
  options: Options,
  request: WriteRequest
): Promise<UpstreamResult> {
  const writer = GMAIL_WRITERS.find(
    (candidate) => candidate.kind === request.intentKind
  )
  if (writer === undefined)
    throw new Error("no Gmail write adapter for this intent kind")
  const decoded = await writer.intentFromRequest(
    {
      method: request.method,
      url: request.url,
      body: JSON.parse(request.body),
    },
    request.connector
  )
  const checked = validateIntent(decoded)
  if (
    !checked.ok ||
    (checked.value.kind !== "email.draft" &&
      checked.value.kind !== "email.send")
  )
    throw new Error("not a Gmail mail write")
  const args = checked.value.args
  const answers =
    checked.value.kind === "email.send" ? checked.value.answers : undefined
  const emailAddress = await authenticatedSender(options, request.connector)
  // The owner signed the sender too, so an account that changed since sends nothing.
  if (
    checked.value.kind === "email.send" &&
    !sentFromApproved(checked.value.from, emailAddress)
  )
    throw new WriteRefusedError("sender_changed")
  const composer = new MailComposer({
    from: emailAddress,
    to: args.to,
    ...(args.cc === undefined ? {} : { cc: args.cc }),
    ...(args.bcc === undefined ? {} : { bcc: args.bcc }),
    subject: args.subject,
    text: args.body,
    ...threadHeaders(answers),
    disableFileAccess: true,
    disableUrlAccess: true,
  }).compile()
  composer.keepBcc = true
  const mime = await composer.build()
  const raw = Buffer.from(mime).toString("base64url")
  const isDraft = checked.value.kind === "email.draft"
  const draftId =
    checked.value.kind === "email.send" ? checked.value.args.draftId : undefined
  const path = isDraft
    ? "/gmail/v1/users/me/drafts"
    : draftId === undefined
      ? "/gmail/v1/users/me/messages/send"
      : "/gmail/v1/users/me/drafts/send"
  const body = isDraft
    ? { message: { raw } }
    : draftId === undefined
      ? {
          raw,
          ...(answers?.threadId === undefined
            ? {}
            : { threadId: answers.threadId }),
        }
      : { id: draftId, message: { raw } }
  const response = await gmailCall(
    options,
    `https://${GMAIL_HOST}${path}`,
    request.connector,
    { method: "POST", body: JSON.stringify(body), sends: !isDraft }
  )
  const result: unknown = isDraft
    ? await response.json()
    : await sentAnswer(response)
  if (!isRecord(result) || typeof result["id"] !== "string")
    throw new Error("Gmail response has no message id")
  const createdDraftId = isDraft ? result["id"] : undefined
  return {
    upstreamRef: createdDraftId ?? result["id"],
    result: {
      id: result["id"],
      ...(createdDraftId === undefined
        ? {}
        : {
            messageId: isRecord(result["message"])
              ? result["message"]["id"]
              : undefined,
          }),
    },
  }
}

type OriginalMessage = { raw: Buffer; threadId?: string }

async function originalMessage(
  options: Options,
  connector: string,
  messageId: string,
  expectedSha256: string
): Promise<OriginalMessage> {
  const response = await gmailCall(
    options,
    itemReadUrl(options.db, connector, GMAIL_MESSAGE_PATH, messageId, "raw"),
    connector,
    { method: "GET" }
  )
  const value: unknown = await response.json()
  const raw = isRecord(value) ? value["raw"] : undefined
  const id = isRecord(value) ? value["id"] : undefined
  const threadId = isRecord(value) ? value["threadId"] : undefined
  if (
    typeof raw !== "string" ||
    typeof id !== "string" ||
    id !== messageId ||
    (threadId !== undefined && typeof threadId !== "string")
  )
    throw new Error("Gmail original message response is invalid")
  const bytes = Buffer.from(raw, "base64url")
  const hash = createHash("sha256").update(bytes).digest("hex")
  if (hash !== expectedSha256)
    throw new Error("Gmail original message changed after approval")
  return { raw: bytes, ...(threadId === undefined ? {} : { threadId }) }
}

async function authenticatedSender(
  options: Options,
  connector: string
): Promise<string> {
  const response = await gmailCall(
    options,
    profileReadUrl(options.db, connector),
    connector,
    { method: "GET" }
  )
  const profile: unknown = await response.json()
  const emailAddress = isRecord(profile) ? profile["emailAddress"] : undefined
  if (typeof emailAddress !== "string" || emailAddress.length === 0)
    throw new Error("Gmail profile has no sender identity")
  recordConnectorAccountEmail(options.db, connector, emailAddress)
  return emailAddress
}

type ParsedAddress = { address?: string }
type ParsedAddresses = { value: ParsedAddress[] }
function addressList(
  value: ParsedAddresses | ParsedAddresses[] | undefined
): string[] {
  const groups =
    value === undefined ? [] : Array.isArray(value) ? value : [value]
  return groups.flatMap((group) =>
    group.value.flatMap((entry) =>
      entry.address ? [withAsciiDomain(entry.address)] : []
    )
  )
}

function replyRecipients(
  original: Awaited<ReturnType<typeof simpleParser>>,
  identity: string,
  replyAll: boolean
): { to: string[]; cc: string[] } {
  const normalizedIdentity = identity.toLocaleLowerCase()
  const seen = new Set([normalizedIdentity])
  const unique = (items: readonly string[]) =>
    items.filter((item) => {
      const key = item.toLocaleLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  const replyTo = addressList(original.replyTo)
  const to = unique(replyTo.length > 0 ? replyTo : addressList(original.from))
  if (!replyAll) return { to, cc: [] }
  const cc = unique([...addressList(original.to), ...addressList(original.cc)])
  return to.length === 0 ? { to: cc, cc: [] } : { to, cc }
}

function sameRecipients(
  left: readonly string[],
  right: readonly string[]
): boolean {
  const a = [...new Set(left.map((item) => item.toLocaleLowerCase()))].sort()
  const b = [...new Set(right.map((item) => item.toLocaleLowerCase()))].sort()
  return a.length === b.length && a.every((item, index) => item === b[index])
}

function headerText(
  mail: Awaited<ReturnType<typeof simpleParser>>,
  key: string
): string | undefined {
  const value = mail.headers.get(key)
  return typeof value === "string" ? value : undefined
}

function referencesText(
  mail: Awaited<ReturnType<typeof simpleParser>>
): string {
  const value = mail.headers.get("references")
  if (typeof value === "string") return value
  if (Array.isArray(value))
    return value
      .filter((part): part is string => typeof part === "string")
      .join(" ")
  return ""
}

function prefixedSubject(
  prefix: "Re" | "Fwd",
  subject: string | undefined
): string {
  const value = (subject ?? "").trim()
  const already = prefix === "Re" ? /^re:/i : /^(fwd?|fw):/i
  return already.test(value) ? value : `${prefix}: ${value}`.trim()
}

async function sendReplyOrForward(
  options: Options,
  request: WriteRequest
): Promise<UpstreamResult> {
  // The executor request is an internal, hash-checked intent envelope. Decode it here, then
  // project only approved recipient/body fields plus source-derived thread metadata into Gmail's
  // raw MIME API request; the envelope itself is never sent upstream.
  const writer = GMAIL_WRITERS.find(
    (candidate) => candidate.kind === request.intentKind
  )
  if (writer === undefined) throw new Error("no Gmail reply or forward writer")
  const decoded = await writer.intentFromRequest(
    {
      method: request.method,
      url: request.url,
      body: JSON.parse(request.body),
    },
    request.connector
  )
  const checked = validateIntent(decoded)
  if (
    !checked.ok ||
    (checked.value.kind !== "email.reply" &&
      checked.value.kind !== "email.forward")
  )
    throw new Error("not a Gmail reply or forward")
  const original = await originalMessage(
    options,
    request.connector,
    checked.value.args.messageId,
    checked.value.args.messageSha256
  )
  const parsed = await simpleParser(original.raw)
  const from = await authenticatedSender(options, request.connector)
  let mime: Buffer
  let body: { raw: string; threadId?: string }
  if (checked.value.kind === "email.reply") {
    const args = checked.value.args
    if (!original.threadId)
      throw new Error("Gmail original message has no thread id")
    const recipients = replyRecipients(parsed, from, args.replyAll)
    if (
      !sameRecipients(recipients.to, args.to) ||
      !sameRecipients(recipients.cc, args.cc ?? [])
    )
      throw new Error(
        "Gmail reply recipients differ from the approved recipients"
      )
    const messageId = headerText(parsed, "message-id")
    const priorReferences = referencesText(parsed)
    const references = [priorReferences, messageId].filter(Boolean).join(" ")
    const written = {
      to: args.to,
      ...(args.cc === undefined ? {} : { cc: args.cc }),
      subject: prefixedSubject("Re", parsed.subject),
      text: args.body,
    }
    if (!(await readsAsWritten(written)))
      throw new WriteRefusedError(NOT_AS_WRITTEN_REASON)
    const composer = new MailComposer({
      from,
      ...written,
      ...(messageId === undefined ? {} : { inReplyTo: messageId }),
      ...(references === "" ? {} : { references }),
      disableFileAccess: true,
      disableUrlAccess: true,
    }).compile()
    mime = await composer.build()
    body = {
      raw: Buffer.from(mime).toString("base64url"),
      threadId: original.threadId,
    }
  } else {
    const args = checked.value.args
    const written = {
      to: args.to,
      subject: prefixedSubject("Fwd", parsed.subject),
      text: args.note ?? "",
    }
    if (!(await readsAsWritten(written)))
      throw new WriteRefusedError(NOT_AS_WRITTEN_REASON)
    const composer = new MailComposer({
      from,
      ...written,
      attachments: [
        {
          filename: "forwarded.eml",
          content: original.raw,
          contentType: "message/rfc822",
        },
      ],
      disableFileAccess: true,
      disableUrlAccess: true,
    }).compile()
    mime = await composer.build()
    body = { raw: Buffer.from(mime).toString("base64url") }
  }
  const response = await gmailCall(
    options,
    `https://${GMAIL_HOST}${GMAIL_SEND_PATH}`,
    request.connector,
    { method: "POST", body: JSON.stringify(body), sends: true }
  )
  const result = await sentAnswer(response)
  return { upstreamRef: result.id, result: { id: result.id } }
}

/**
 * The Gmail health probe run after a connect (#98): the pinned profile read with the compose
 * client's credential, refreshed from the stored refresh token. A refused grant is auth_failed.
 */
export function gmailProbe(options: Options): ConnectorProbe {
  return async () => {
    try {
      await authenticatedSender(options, GMAIL_CONNECTOR)
      return "ok"
    } catch (error) {
      return error instanceof GrantRevokedError ||
        error instanceof ConnectorDisabledError
        ? "auth_failed"
        : "unavailable"
    }
  }
}

/** How long one read of a conversation may take: an approval waits for it. */
const CONVERSATION_READ_MS = 10_000
/** Labels of a thread's messages that nobody wrote to the others in it. */
const NOT_WRITTEN = ["DRAFT", "TRASH", "SPAM"]

/** One minimal read of a message or thread, which holds no body. The answer must be about `id`. */
async function minimalRead(
  options: Options,
  pattern: GmailItemPath,
  id: string
): Promise<Record<string, unknown>> {
  const response = await gmailCall(
    options,
    itemReadUrl(options.db, GMAIL_CONNECTOR, pattern, id),
    GMAIL_CONNECTOR,
    { method: "GET", signal: AbortSignal.timeout(CONVERSATION_READ_MS) }
  )
  const value: unknown = await response.json()
  if (!isRecord(value) || value["id"] !== id)
    throw new Error("Gmail answered about another item")
  return value
}

/** Whether one message of a thread, as Gmail lists it, was written after `since`. */
function writtenSince(
  message: unknown,
  threadId: string,
  since: number
): boolean {
  const date = isRecord(message) ? message["internalDate"] : undefined
  const labels = isRecord(message) ? (message["labelIds"] ?? []) : undefined
  if (
    !isRecord(message) ||
    message["threadId"] !== threadId ||
    typeof date !== "string" ||
    !/^\d{1,15}$/.test(date) ||
    !Array.isArray(labels) ||
    !labels.every((label) => typeof label === "string")
  )
    throw new Error("unreadable Gmail thread")
  return (
    Number(date) > since && !labels.some((label) => NOT_WRITTEN.includes(label))
  )
}

/**
 * The check for a reply that goes out through Gmail, with the client that would send it. A message
 * never changes its thread, so the thread's id is read once: a waiting reply is looked at every few
 * minutes, and each read takes one request from the connector's daily budget. A message that is gone
 * has not moved on: the send then says so itself.
 */
export function gmailConversation(options: Options): ConversationCheck {
  const threads = new Map<string, string>()
  return async (intent, since) => {
    if (intent.kind !== "email.reply") throw new Error("not an email reply")
    const { messageId } = intent.args
    let threadId: unknown = threads.get(messageId)
    if (threadId === undefined) {
      try {
        threadId = (await minimalRead(options, GMAIL_MESSAGE_PATH, messageId))[
          "threadId"
        ]
      } catch (error) {
        if (error instanceof GmailCallError && error.status === 404)
          return false
        throw error
      }
    }
    if (typeof threadId !== "string" || threadId === "")
      throw new Error("Gmail message has no thread id")
    threads.set(messageId, threadId)
    const thread = await minimalRead(options, THREAD_PATH, threadId)
    const messages = thread["messages"]
    if (!Array.isArray(messages) || messages.length === 0)
      throw new Error("unreadable Gmail thread")
    // Every message is parsed before the answer, so an odd one is never passed over.
    return messages
      .map((message) => writtenSince(message, threadId, since))
      .includes(true)
  }
}

export function gmailWriteTransport(options: Options): WriteTransport {
  return async (request) => {
    let changed = false
    try {
      return await write(
        { ...options, onChanged: () => (changed = true) },
        request
      )
    } catch (error) {
      throw neverConnected(error) && !changed
        ? new NothingSentError(error)
        : error
    }
  }
}

async function write(
  options: Options,
  request: WriteRequest
): Promise<UpstreamResult> {
  if (
    request.intentKind === "email.draft" ||
    request.intentKind === "email.send"
  )
    return sendMail(options, request)
  if (
    request.intentKind === "email.reply" ||
    request.intentKind === "email.forward"
  )
    return sendReplyOrForward(options, request)
  const ids = await requestedIds(request)
  const send = () =>
    gmailCall(options, request.url, request.connector, {
      method: request.method,
      body: request.body,
    })
  switch (request.intentKind) {
    case "email.markRead": {
      const prior = await labelsBefore(options, request.connector, ids)
      await send()
      const previouslyUnread = ids.filter((id) => prior[id]?.includes(UNREAD))
      return { upstreamRef: null, result: { previouslyUnread } }
    }
    case "email.label":
    case "email.archive":
    case "email.trash": {
      const priorLabels = await labelsBefore(options, request.connector, ids)
      await send()
      return { upstreamRef: null, result: { priorLabels } }
    }
    case "email.untrash": {
      const body: unknown = JSON.parse(request.body)
      if (!isRecord(body) || !Array.isArray(body["restores"]))
        throw new Error("invalid Gmail untrash request")
      for (const entry of body["restores"]) {
        if (
          !isRecord(entry) ||
          typeof entry["messageId"] !== "string" ||
          !Array.isArray(entry["labels"]) ||
          !entry["labels"].every((label) => typeof label === "string")
        )
          throw new Error("invalid Gmail untrash request")
        const labels = entry["labels"]
        const wasTrashed = labels.includes("TRASH")
        await gmailCall(options, request.url, request.connector, {
          method: "POST",
          body: JSON.stringify({
            ids: [entry["messageId"]],
            addLabelIds: labels,
            ...(wasTrashed ? {} : { removeLabelIds: ["TRASH"] }),
          }),
        })
      }
      return { upstreamRef: null, result: {} }
    }
    default:
      await send()
      return { upstreamRef: null, result: {} }
  }
}
