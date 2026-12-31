import {
  GateRequestError,
  GateUnavailableError,
  GateUnconfirmedError,
} from "@eido/gate"
import type {
  AskFound,
  AccessTryAnswer,
  AccessTryRequest,
  CoreApiAccountList,
  CoreApiAssignmentList,
  CoreApiAskReaders,
  CoreApiAskRequest,
  CoreApiAskResponse,
  CoreApiConnectorSyncStatus,
  CoreApiEntity,
  CoreApiEntityList,
  CoreApiDefaultEntity,
  CoreApiError,
  CoreApiProfile,
  CoreApiProfileResponse,
  GateConnectorHealth,
  GateProposeResult,
  Logger,
  ProfileAccountAssignment,
} from "@eido/schemas"
import {
  validateAccessTryRequest,
  validateCoreApiAskRequest,
  validateCoreApiCollectionMembersRequest,
  validateCoreApiCollectionRequest,
  validateCoreApiCollectionUpdate,
  validateCoreApiConversationCreate,
  validateCoreApiConfirmExtractionRequest,
  validateCoreApiDefaultEntityRequest,
  validateCoreApiMailArchiveRequest,
  validateCoreApiMailSenderRequest,
  validateCoreApiMemoryChange,
  validateCoreApiMemoryDelete,
  validateCoreApiMemoryRequest,
  validateCoreApiMemoryUndo,
  validateCoreApiTextsClearRequest,
  validateCoreApiReplyDraftRequest,
  validateCoreApiProposalRequest,
  validateCoreApiConfirmCardRequest,
  validateGateIntentProposal,
  validateIntent,
  validatePasswordNoticeAnswer,
  validatePasswordTidyRequest,
} from "@eido/schemas"
import type { IntentClient, IntentProposal } from "@eido/gate"
import {
  PASSWORD_NOTICE_PATH,
  PASSWORD_TIDY_PATH,
  answerPasswordNotice,
  passwordItem,
  passwordNotice,
} from "../access/passwords"
import { ACCESS_TRY_PATH, AccessTryInvalid } from "../access/try"
import type { AskDeps, AskResult } from "../ask/types"
import {
  ASK_LEANINGS_PATH,
  ASK_LEANINGS_RESET_PATH,
  askLeaningsResetRoute,
  askLeaningsRoute,
} from "./ask-leanings-route"
import { createAskOnce } from "./ask-once"
import { ASK_STOP_PATH, askStopRoute, createAskStops } from "./ask-stops"
import { assignableAccounts } from "../connectors/accounts"
import type { KnownAccount } from "../connectors/accounts"
import type { ObligationStateStore } from "../ledger/obligation-state"
import {
  DOCUMENT_BLOB_PATH,
  DOCUMENT_TYPE_PATH,
  documentBlobRoute,
  documentsRoute,
  setOwnerDocumentType,
} from "./documents-route"
import type { DocumentsDeps } from "./documents-route"
import { confirmExtractionField } from "../ledger/confirm"
import { LedgerError } from "../ledger/errors"
import { ProfileError } from "../profile/errors"
import type { ProfileErrorCode } from "../profile/errors"
import type { ProfileStore } from "../profile/store"
import { ownersTimezone } from "../profile/timezone"
import type { ConversationStore } from "../conversation/store"
import {
  CONVERSATION_SEARCH_PATH,
  conversationSearchRoute,
} from "./conversation-search-route"
import {
  CONVERSATION_GET_PATH,
  conversationGetRoute,
} from "./conversation-get-route"
import { BRIEF_PATH, briefRoute } from "./brief-route"
import type { PendingApprovals } from "./brief-route"
import { crossSiteRefused } from "./request-origin"
import { HALF_UPDATED } from "./caller-role"
import type { Admission, Caller } from "./caller-role"
import { catchUpRoute } from "./catch-up-route"
import type { CatchUpDeps } from "./catch-up-route"
import {
  MAIL_ARCHIVE_PATH,
  MAIL_COUNT_PATH,
  MAIL_PATH,
  MAIL_SENDERS_PATH,
  MAIL_THREAD_PATH,
  mailArchiveRoute,
  mailCountRoute,
  mailListRoute,
  mailSendersRoute,
  mailThreadRoute,
} from "./mail-route"
import type { MailDeps } from "./mail-route"
import {
  TEXTS_CLEAR_PATH,
  TEXTS_WAITING_PATH,
  textsClearRoute,
  textsWaitingRoute,
} from "./texts-route"
import type { TextsDeps } from "./texts-route"
import { MAIL_SIGNALS_PATH, mailSignalsRoute } from "./mail-signals-route"
import { passwordTidyRoute } from "./password-tidy-route"
import { THINGS_TODOS_PATH, thingsTodosRoute } from "./things-todos-route"
import { dueSoonRoute } from "./due-soon"
import {
  TODAY_EVENTS_PATH,
  appleCalendarCause,
  todayEventsRoute,
} from "./today-events"
import { SIMPLEFIN_SYNC_PATH, simplefinSyncRoute } from "./simplefin-sync-route"
import type { SimpleFinSyncer } from "./simplefin-sync-route"
import {
  SIMPLEFIN_ACCOUNTS_PATH,
  SIMPLEFIN_ASSIGNMENTS_PATH,
  assignSimpleFinAccountRoute,
  listSimpleFinAccountsRoute,
} from "./simplefin-accounts-route"
import type { SimpleFinAccountsDeps } from "./simplefin-accounts-route"
import { CONFIRM_CARD_PATH } from "./confirm-card-route"
import type { ConfirmCardResolver } from "./confirm-card-route"
import { PROPOSALS_PATH } from "./proposal-route"
import type { ProposalOutcome, ProposalPicks } from "./proposal-route"
import {
  PREPARED_REPLIES_PATH,
  preparedRepliesRoute,
} from "./prepared-replies-route"
import { REPLY_DRAFT_PATH } from "./reply-draft-route"
import type { ReplyDraftResult, ReplyDrafter } from "./reply-draft-route"
import {
  OBLIGATION_CHANGE_PATH,
  changeObligation,
  listObligationsRoute,
} from "./obligations-route"
import { TRANSACTIONS_PATH, listTransactionsRoute } from "./transactions-route"
import { APPLE_TARGETS_PATH, appleTargetsRoute } from "./apple-targets-route"
import type { AppleTargetsDeps } from "./apple-targets-route"
import { FILE_FOLDERS_PATH, fileFoldersRoute } from "./file-folders-route"
import {
  UPLOAD_REMOVE_PATH,
  UPLOADS_PATH,
  uploadListRoute,
  uploadRemoveRoute,
  uploadRoute,
} from "./upload-route"
import type { UploadsDeps } from "./upload-route"
import {
  COLLECTION_MEMBERS_PATH,
  COLLECTION_PATH,
  COLLECTIONS_PATH,
  CONVERSATION_LIST_PATH,
  collectionCreateRoute,
  collectionListRoute,
  collectionMembersRoute,
  collectionUpdateRoute,
  conversationCreateRoute,
  conversationListRoute,
} from "./collections-route"
import {
  MEMORIES_PATH,
  MEMORY_PATH,
  MEMORY_UNDO_PATH,
  memoryChangeRoute,
  memoryCreateRoute,
  memoryDeleteRoute,
  memoryUndoRoute,
  memoryListRoute,
} from "./memories-route"
import type { MemoryRouteResult } from "./memories-route"
import type { MemoryStore } from "../memory/types"
import { isCollectionArchived } from "../collections/collections"
import type { CollectionDeps } from "../collections/collections"
import type { FileFoldersDeps } from "./file-folders-route"
import {
  ROUTINES_PATH,
  ROUTINE_DRAFT_PATH,
  ROUTINE_TRY_PATH,
  routineDraftRoute,
  routineTryRoute,
} from "./routines-route"
import type { RoutineRoutes } from "../routines/index"
import {
  CLEAN_NAMES_BODY_BYTES,
  CLEAN_NAMES_PATH,
  cleanNamesRoute,
} from "./clean-names-route"
import type { CleanNamer } from "./clean-names-route"
import { VOICE_TURN_PATH, voiceTurnRoute } from "./voice-turn-route"
import type { VoiceTurner } from "./voice-turn-route"

export interface ApiDeps {
  profile: ProfileStore
  /** Read-only projection from the gate; no connector credentials or mail payloads. */
  connectorHealth?: () => Promise<GateConnectorHealth["connectors"]>
  /** A SimpleFIN sync on request (#546). When absent (SimpleFIN is not configured), the route is not served. */
  syncSimpleFin?: SimpleFinSyncer
  /** SimpleFIN accounts and their entities (#545). When absent (SimpleFIN is not configured), the routes are not served. */
  simplefinAccounts?: SimpleFinAccountsDeps
  /** The Apple calendars and reminder lists the edit form offers (#991). Absent: Apple is not configured, so the route is not served. */
  appleTargets?: AppleTargetsDeps
  /** The folders of an approved file root, for the edit form's Folder picker (#991). Absent: no file connector, so the route is not served. */
  fileFolders?: FileFoldersDeps
  /** File uploads (#1302). Absent: no parser is configured, so `/uploads` is not served. */
  uploads?: UploadsDeps
  /** Collections of documents and the thread list (#1304), over the data plane database. Absent: neither is served. */
  collections?: CollectionDeps
  /** Accounts the configured connectors have reported. Absent: none are configured. */
  connectorAccounts?: () => readonly KnownAccount[]
  /** Each connector's last sync outcome since core started. Absent: no sync has anything to report. */
  connectorSyncStatus?: () => CoreApiConnectorSyncStatus["connectors"]
  /**
   * Host header values core answers to, such as `127.0.0.1:8789`. A request with any other
   * Host gets 421. This stops a page that rebinds its own domain to the listen address (DNS
   * rebinding) from driving core through the owner's browser.
   */
  allowedHosts: readonly string[]
  /**
   * The path prefix core is served under, such as `/api/core` when `tailscale serve` forwards
   * the prefix (#178). Routes are answered only under it; every other path is 404. Empty or
   * absent: routes are at the root.
   */
  basePath?: string
  /**
   * The ask pipeline (`ask` bound to its index, queue and budget). When absent, `/ask` is not
   * served.
   */
  ask?: (
    question: string,
    caller: {
      role: "owner" | "assistant"
      /** Set for a streamed ask: hears the answer's provisional text as it is written. */
      onText?: (delta: string) => void
      /** Set for a streamed ask: hears what the search found, before the answer's first word. */
      onFound?: AskDeps["onFound"]
      /**
       * Aborts when the caller stops the question (`POST /ask/stop`), and when the caller of a
       * plain JSON ask goes away. The ask then rejects and stores no answer, unless the gate had
       * accepted a change it proposed: that one ends and is stored as any other.
       */
      signal: AbortSignal
      /**
       * Set when a composer saw the whole question being typed (`CoreApiAskRequest.typed`). No
       * memory is saved from any other.
       */
      typed?: true
      /**
       * The thread this question continues: `"ask"` (the default thread) or one from
       * `POST /conversations`. Only the owner's continues it; any other stands alone.
       */
      conversationId: string
      /**
       * The owner spoke the question and hears the answer, so no AI outside eido is asked, and a change
       * proposed from it waits for the owner.
       */
      spoken: boolean
      /**
       * The AIs outside eido that may be asked about it, of those the owner's rules allow. Unset, the
       * rules alone decide.
       */
      outside?: readonly string[]
      /** The caller's id for the question, which its stored turn takes. */
      askId?: string
    }
  ) => Promise<AskResult>
  /** What core alone knows of the AIs outside eido it can ask. Absent, `/ask/readers` is not served. */
  askReaders?: CoreApiAskReaders
  /**
   * Drafts one reply for an owed-reply obligation or an open text conversation
   * (`createReplyDrafter`). When absent (no model configured), `/replies/draft` and
   * `/replies/prepared` are not served.
   */
  draftReply?: ReplyDrafter
  /**
   * Proposes intents for the request text (`createProposer`). Only the owner's own request is
   * shaped by their memories, so the caller's role goes along, and whether it was said aloud. When absent (no model configured),
   * `/proposals` is not served.
   */
  proposeFromText?: (
    text: string,
    picks: ProposalPicks,
    caller: { spoken: boolean; role: "owner" | "assistant" }
  ) => Promise<ProposalOutcome>
  /**
   * Opens the confirm card for a deferred extraction line (`createConfirmCardResolver`). When
   * absent, `/extractions/confirm-card` is not served.
   */
  confirmCard?: ConfirmCardResolver
  /** Proposes a validated intent through the gate; absent when the gate client is unavailable. */
  propose?: IntentClient["propose"]
  /** The gate's intent status, read for `hasDraftIntent` on `/obligations`; absent, no row has a draft. */
  intentStatus?: IntentClient["status"]
  /** How many approvals wait in the gate, for the latest morning brief (#40). Absent: the brief carries no count. */
  pendingApprovals?: PendingApprovals
  /** Local obligation state changes (#104). When absent, `/obligations/...` is not served. */
  obligations?: ObligationStateStore
  /** The data DB the Documents list and viewer, Today due-soon and morning brief read. When absent, none of them is served. */
  documents?: DocumentsDeps
  /**
   * The access test bench (ADR 0023): what a party would get of a text under rules the owner is
   * editing. Nothing of it is kept. Absent, no model is configured, and the route answers busy.
   */
  tryAccess?: (
    request: AccessTryRequest,
    signal: AbortSignal
  ) => Promise<AccessTryAnswer>
  /** The owner's routines (ADR 0028). When absent, `/routines` is not served. */
  routines?: RoutineRoutes
  /** The Mail page (#1425): its list, threads, sender marks and archive proposals. When absent, `/mail` is not served. */
  mail?: MailDeps
  /** What the owner told eido about how they like things (ADR 0027). When absent, `/memories` is not served. */
  memories?: MemoryStore
  /** The text conversations that wait for the owner. When absent, `/texts/waiting` and `/texts/clear` are not served. */
  texts?: TextsDeps
  /** The catch-up: the whole inbox in groups, and clearing them. When absent, `/catch-up` is not served. */
  catchUp?: CatchUpDeps
  /** The conversation store behind `/conversations/search`. When absent, the route is not served. */
  conversations?: ConversationStore
  /** Told that the app reads its conversations, which it does when it opens. */
  onOpened?: () => void
  /** The clock `/today/due-soon` and `/today/events` read "today" from. Absent: the system clock. */
  now?: () => Date
  /**
   * Who is calling, or why they are refused (ADR 0010). The listener always sets it
   * (`listenCoreApi`); without it the handler answers everyone as the owner, which is for a test of
   * one route. The assistant role is offered read settings tools only (ADR 0015), and no memory or
   * earlier turn of the owner's.
   */
  admit?: Admission
  /** Whether the gate is older than core and cannot be asked about sessions, for the health check. */
  gateOutdated?: () => Promise<boolean>
  /**
   * One voice turn (ADR 0016): a transcribed question answered on the Mac by the Ask
   * pipeline. When absent (no model configured), `/voice/turn` is not served.
   */
  voiceTurn?: VoiceTurner
  /** Looks for the names in a text the owner is cleaning. Absent: `/clean/names` is not served. */
  cleanNames?: CleanNamer
  /** Route-level events (`voice.turn` outcome). Absent: nothing is logged here. */
  log?: Logger
}

export type ApiHandler = (request: Request) => Promise<Response>

type ErrorCode = CoreApiError["error"]["code"]

const STATUS: Record<ErrorCode, number> = {
  invalid: 422,
  duplicate_name: 409,
  duplicate_tag: 409,
  not_found: 404,
  entity_required: 422,
  entity_in_use: 409,
  invalid_transition: 409,
  bad_request: 400,
  unsupported_media_type: 415,
  unsupported_format: 415,
  payload_too_large: 413,
  method_not_allowed: 405,
  misdirected_request: 421,
  busy: 503,
  rate_limited: 429,
  gate_unavailable: 503,
  unconfirmed: 503,
  gate_refused: 422,
  connector_paused: 409,
  changed: 409,
  draft_exists: 409,
  value_changed: 409,
  no_draft: 422,
  unauthenticated: 401,
  forbidden: 403,
  internal: 500,
}

/**
 * Answers without a session, and says only that core runs and reaches a gate it can work with. The
 * stack waits for it after a start.
 */
export const HEALTH_PATH = "/healthz"

/** Largest request body core reads. Profile and entity writes are a few KB at most. */
export const MAX_BODY_BYTES = 64 * 1024

/** For what is tried before it is saved: a whole set of access rules, or a routine with its texts. */
export const MAX_TRY_BYTES = 1024 * 1024

class HttpError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  })
}

/** A caller asks for a streamed answer with `Accept: text/event-stream`. */
function wantsStream(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes("text/event-stream")
}

/**
 * The streamed answer to `POST /ask`, as server-sent events (one JSON object per event):
 *
 * - `found`: `AskFound`, the best matches of a search in rank order, at most 5. Sent once, before
 *   the first `delta`, and only for the owner's own search that matched something. The answer may
 *   cite others, or none of them. A match whose text looks like an injection attempt has no title.
 * - `delta`: `{ text }`, provisional answer text, in order. It is never a citation tag or a count
 *   the model wrote itself. A client shows it as unchecked and replaces it on `final`.
 * - `final`: the checked `CoreApiAskResponse` (citations, coverage, figures). It is the last event
 *   of a successful stream and replaces every `delta`.
 * - `error`: a `CoreApiError`, the last event of a failed stream; the `delta` text before it was
 *   never checked and must not be kept.
 *
 * An `error` with code `unconfirmed` means that a change the question asked for may have been made.
 *
 * Failures before the first byte (invalid input, no ask configured) are the ordinary JSON errors
 * with their status; once the stream has started the status is already 200, so a failure is an
 * `error` event, with no text from the cause.
 *
 * A question stopped with `POST /ask/stop` ends its stream with no further event, but for one that
 * had already proposed a change or ended: its `final` still comes, since its answer is stored. A
 * caller that only goes away stops nothing: a locked phone finds the answer in the thread.
 */
function askEventStream(
  signal: AbortSignal,
  run: (
    hears: Required<Pick<AskDeps, "onText" | "onFound">>
  ) => Promise<AskResult>
): Response {
  const encoder = new TextEncoder()
  let open = true
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown, stored = false): void => {
        if (open && (stored || !signal.aborted))
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          )
      }
      const pump = async (): Promise<void> => {
        try {
          const result: CoreApiAskResponse = await run({
            onText: (text) => send("delta", { text }),
            onFound: (items) => send("found", { items } satisfies AskFound),
          })
          send("final", result, true)
        } catch (error) {
          send("error", { error: askError(error) } satisfies CoreApiError)
        }
        if (open) controller.close()
        open = false
      }
      void pump()
    },
    cancel() {
      open = false
    },
  })
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    },
  })
}

/** What a gate that did not answer means: that nothing was proposed, or that nobody can say. */
function gateError(error: GateUnavailableError): CoreApiError["error"] {
  return error instanceof GateUnconfirmedError
    ? { code: "unconfirmed", message: "a change may have been made" }
    : { code: "gate_unavailable", message: "gate unavailable" }
}

/** Why an ask failed, with no text from the cause. Busy means that it proposed nothing. */
function askError(error: unknown): CoreApiError["error"] {
  return error instanceof GateUnavailableError
    ? gateError(error)
    : { code: "busy", message: "ask is temporarily unavailable" }
}

/**
 * The response, unless the session it is for ended while it was made. A stream is held to that
 * before each event, and ends with the refusal as its `error` event. While the gate does not answer
 * the output is held, not dropped: `ended` waits for it.
 */
async function whileSignedIn(
  response: Response,
  ended: Caller["ended"]
): Promise<Response> {
  const refused = await ended()
  if (refused !== null) {
    await response.body?.cancel()
    return refused
  }
  if (
    response.body === null ||
    response.headers.get("content-type") !== "text/event-stream"
  )
    return response
  const watched = new TransformStream<Uint8Array, Uint8Array>({
    async transform(event, controller) {
      const late = await ended()
      if (late === null) return controller.enqueue(event)
      controller.enqueue(
        new TextEncoder().encode(`event: error\ndata: ${await late.text()}\n\n`)
      )
      controller.terminate()
    },
  })
  return new Response(response.body.pipeThrough(watched), response)
}

/**
 * The answer to a request whose caller stopped it or went away: nobody reads it, so it is only
 * what the request log shows, and it is not a failure.
 */
const stopped = (): Response => new Response(null, { status: 499 })

function failure(
  code: ErrorCode,
  message: string,
  extra: Partial<CoreApiError["error"]> = {}
): Response {
  const body: CoreApiError = { error: { code, message, ...extra } }
  return json(body, STATUS[code])
}

/**
 * Store issues are "path: message". Schema issues start with "$.", which the field name
 * drops. An issue with no path gets the empty field.
 */
export function toFieldErrors(
  issues: readonly string[]
): { field: string; message: string }[] {
  return issues.map((issue) => {
    const split = issue.indexOf(": ")
    if (split === -1) return { field: "", message: issue }
    return {
      field: issue.slice(0, split).replace(/^\$\.?/, ""),
      message: issue.slice(split + 2),
    }
  })
}

function profileFailure(error: ProfileError): Response {
  const code: ProfileErrorCode = error.code
  if (code === "invalid") {
    return failure(code, "invalid input", {
      fields: toFieldErrors(error.details),
    })
  }
  if (code === "entity_in_use") {
    return failure(code, "entity is still referenced", {
      referencedBy: [...error.details],
    })
  }
  return failure(code, error.message)
}

/**
 * Writes require a JSON content type. Besides parsing, this keeps cross-site forms out: a
 * browser sends application/json cross-origin only after a CORS preflight, which core does not
 * answer.
 */
async function readJson(
  request: Request,
  maxBytes: number = MAX_BODY_BYTES
): Promise<unknown> {
  const type = request.headers.get("content-type") ?? ""
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new HttpError(
      "unsupported_media_type",
      "content-type must be application/json"
    )
  }
  const declared = Number(request.headers.get("content-length") ?? 0)
  if (declared > maxBytes) {
    throw new HttpError("payload_too_large", "request body too large")
  }
  const body = await request.text()
  if (new TextEncoder().encode(body).length > maxBytes) {
    throw new HttpError("payload_too_large", "request body too large")
  }
  try {
    return JSON.parse(body) as unknown
  } catch {
    throw new HttpError("bad_request", "body is not valid JSON")
  }
}

/** Which AIs outside eido core can ask (ADR 0012). */
const ASK_READERS_PATH = "/ask/readers"

/** The thread an ask continues when the request names none. */
const DEFAULT_THREAD = "ask"

function readQuestion(body: CoreApiAskRequest): string {
  return body.question.trim()
}

const ENTITY_PATH = /^\/entities\/([^/]+)$/

/** The path below `basePath`, or null when the request is outside it. */
export function routePath(pathname: string, basePath: string): string | null {
  if (basePath === "") return pathname
  if (pathname === basePath) return "/"
  return pathname.startsWith(`${basePath}/`)
    ? pathname.slice(basePath.length)
    : null
}

export function createApiHandler(deps: ApiDeps): ApiHandler {
  const { profile } = deps
  const basePath = deps.basePath ?? ""
  const allowedHosts = new Set(deps.allowedHosts.map((h) => h.toLowerCase()))
  const once = createAskOnce(
    (askId) => deps.conversations?.hasTurn(askId) ?? false
  )
  const stops = createAskStops()

  /** Refuses what is not for core or not from someone who may ask, then answers. */
  async function enter(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const host = (request.headers.get("host") ?? url.host).toLowerCase()
    if (!allowedHosts.has(host)) {
      return failure("misdirected_request", "host not served")
    }
    const method = request.method
    if (
      crossSiteRefused({
        method,
        secFetchSite: request.headers.get("sec-fetch-site"),
        origin: request.headers.get("origin"),
        host,
        allowedHosts,
      })
    ) {
      const refused = failure(
        "misdirected_request",
        "cross-site request refused"
      )
      return new Response(refused.body, {
        status: 403,
        headers: refused.headers,
      })
    }
    const local = routePath(url.pathname, basePath)
    if (local === null) return failure("not_found", "no such route")
    const path = local.replace(/(.)\/$/, "$1")
    if (path === HEALTH_PATH && method === "GET") {
      // For the Mac's own checks, which have no session: that core runs and reaches the gate.
      await deps.connectorHealth?.()
      return (await deps.gateOutdated?.()) === true
        ? failure("gate_unavailable", HALF_UPDATED)
        : json({ ok: true })
    }
    const caller = await deps.admit?.(request, path)
    if (caller instanceof Response) return caller
    const role = caller?.role ?? "owner"
    const response = await route(request, { url, method, path, role })
    return caller === undefined
      ? response
      : whileSignedIn(response, caller.ended)
  }

  async function route(
    request: Request,
    {
      url,
      method,
      path,
      role,
    }: { url: URL; method: string; path: string; role: Caller["role"] }
  ): Promise<Response> {
    const notAllowed = (...methods: string[]): Response => {
      const response = failure("method_not_allowed", "method not allowed")
      response.headers.set("allow", methods.join(", "))
      return response
    }

    if (path === "/profile") {
      if (method === "GET") {
        const current = await profile.getProfile()
        const body: CoreApiProfileResponse = current ? { profile: current } : {}
        return json(body)
      }
      if (method === "PATCH") {
        const body: CoreApiProfile = await profile.updateProfile(
          await readJson(request)
        )
        return json(body)
      }
      return notAllowed("GET", "PATCH")
    }

    if (path === "/default-entity") {
      if (method === "GET") {
        const body: CoreApiDefaultEntity = {
          entityId: await profile.getDefaultEntityId(),
        }
        return json(body)
      }
      if (method === "PUT") {
        const validation = validateCoreApiDefaultEntityRequest(
          await readJson(request)
        )
        if (!validation.ok) {
          return failure("invalid", "invalid input", {
            fields: toFieldErrors(validation.errors),
          })
        }
        const body: CoreApiDefaultEntity = {
          entityId: await profile.setDefaultEntityId(validation.value.entityId),
        }
        return json(body)
      }
      return notAllowed("GET", "PUT")
    }

    if (path === "/connectors/health") {
      if (method !== "GET") return notAllowed("GET")
      if (deps.connectorHealth === undefined) {
        return failure("gate_unavailable", "connector health unavailable")
      }
      const body: GateConnectorHealth = {
        connectors: await deps.connectorHealth(),
      }
      return json(body)
    }

    if (path === SIMPLEFIN_SYNC_PATH && deps.syncSimpleFin !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const { status, body } = await simplefinSyncRoute(deps.syncSimpleFin)
      return json(body, status)
    }

    if (
      path === SIMPLEFIN_ACCOUNTS_PATH &&
      deps.simplefinAccounts !== undefined
    ) {
      if (method !== "GET") return notAllowed("GET")
      return json(listSimpleFinAccountsRoute(deps.simplefinAccounts))
    }

    if (
      path === SIMPLEFIN_ASSIGNMENTS_PATH &&
      deps.simplefinAccounts !== undefined
    ) {
      if (method !== "PUT") return notAllowed("PUT")
      const result = await assignSimpleFinAccountRoute(
        deps.simplefinAccounts,
        await readJson(request)
      )
      if (result.ok) return json(result.body)
      return failure(
        result.code,
        result.message,
        result.issues === undefined
          ? {}
          : { fields: toFieldErrors(result.issues) }
      )
    }

    if (path === "/connectors/accounts") {
      if (method !== "GET") return notAllowed("GET")
      const known = deps.connectorAccounts?.() ?? []
      if (known.length > 0 && deps.connectorHealth === undefined) {
        return failure("gate_unavailable", "connector health unavailable")
      }
      const health =
        deps.connectorHealth === undefined || known.length === 0
          ? []
          : await deps.connectorHealth()
      const body: CoreApiAccountList = {
        accounts: assignableAccounts(known, health),
      }
      return json(body)
    }

    if (path === "/connectors/sync-status") {
      if (method !== "GET") return notAllowed("GET")
      const body: CoreApiConnectorSyncStatus = {
        connectors: deps.connectorSyncStatus?.() ?? [],
      }
      return json(body)
    }

    if (path === "/entities") {
      if (method === "GET") {
        const body: CoreApiEntityList = {
          entities: await profile.listEntities(),
        }
        return json(body)
      }
      if (method === "POST") {
        const body: CoreApiEntity = await profile.createEntity(
          await readJson(request)
        )
        return json(body, 201)
      }
      return notAllowed("GET", "POST")
    }

    const entityMatch = ENTITY_PATH.exec(path)
    if (entityMatch) {
      let id: string
      try {
        id = decodeURIComponent(entityMatch[1] ?? "")
      } catch {
        throw new HttpError("bad_request", "malformed entity id")
      }
      if (method === "PATCH") {
        const body: CoreApiEntity = await profile.updateEntity(
          id,
          await readJson(request)
        )
        return json(body)
      }
      if (method === "DELETE") {
        await profile.deleteEntity(id)
        return new Response(null, { status: 204 })
      }
      return notAllowed("PATCH", "DELETE")
    }

    if (path === "/ask" && deps.ask !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const raw = await readJson(request)
      const validation = validateCoreApiAskRequest(raw)
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      const question = readQuestion(validation.value)
      const conversationId = validation.value.conversationId ?? DEFAULT_THREAD
      if (conversationId !== DEFAULT_THREAD) {
        const conversation = deps.conversations?.getConversation(conversationId)
        if (conversation === undefined)
          return failure("not_found", "no such conversation")
        if (
          conversation.collectionId !== null &&
          deps.collections !== undefined &&
          isCollectionArchived(deps.collections.db, conversation.collectionId)
        )
          return failure("invalid_transition", "the collection is archived")
      }
      const { askId, spoken = false, outside } = validation.value
      const asked = { role, conversationId, question }
      const earlier =
        askId === undefined ? undefined : once.earlier(askId, asked)
      if (earlier === "other")
        return failure("invalid", "invalid input", {
          fields: [{ field: "askId", message: "names another question" }],
        })
      const { ask } = deps
      const from = {
        role,
        conversationId,
        spoken,
        ...(validation.value.typed === true ? { typed: true as const } : {}),
        ...(outside === undefined ? {} : { outside }),
        ...(askId === undefined ? {} : { askId }),
      }
      // Stop ends the first one, whose answer a repeat waits for.
      const stopping = stops.begin(earlier === undefined ? askId : undefined)
      const answered = (
        signal: AbortSignal,
        hears: Partial<Pick<AskDeps, "onText" | "onFound">> = {}
      ): Promise<AskResult> => {
        if (earlier !== undefined) return earlier.finally(stopping.end)
        const answer = ask(question, { ...from, ...hears, signal }).finally(
          stopping.end
        )
        if (askId !== undefined) once.remember(askId, asked, answer)
        return answer
      }
      if (wantsStream(request)) {
        const { signal } = stopping
        return askEventStream(signal, (hears) => answered(signal, hears))
      }
      const signal = AbortSignal.any([stopping.signal, request.signal])
      let result: AskResult
      try {
        result = await answered(signal)
      } catch (error) {
        if (signal.aborted) return stopped()
        const { code, message } = askError(error)
        return failure(code, message)
      }
      const body: CoreApiAskResponse = result
      return json(body)
    }

    if (path === ASK_STOP_PATH && deps.ask !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const result = askStopRoute(stops, await readJson(request))
      if (result.ok) return new Response(null, { status: 204 })
      return failure(result.code, "invalid input", {
        fields: toFieldErrors(result.issues),
      })
    }

    if (path === ASK_READERS_PATH && deps.askReaders !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      return json(deps.askReaders)
    }

    if (
      (path === ASK_LEANINGS_PATH || path === ASK_LEANINGS_RESET_PATH) &&
      deps.conversations !== undefined
    ) {
      const reset = path === ASK_LEANINGS_RESET_PATH
      if (method !== (reset ? "POST" : "GET"))
        return notAllowed(reset ? "POST" : "GET")
      const result = reset
        ? await askLeaningsResetRoute(
            deps.conversations,
            deps.now?.() ?? new Date()
          )
        : askLeaningsRoute(deps.conversations)
      if (result.ok) return json(result.body)
      return failure(result.code, result.message)
    }

    if (path === VOICE_TURN_PATH && deps.voiceTurn !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const result = await voiceTurnRoute(
        deps.voiceTurn,
        await readJson(request),
        role,
        deps.log ?? (() => undefined),
        request.signal
      )
      if (result.ok) return json(result.body)
      if (result.code === "stopped") return stopped()
      if (result.code === "busy") {
        return failure("busy", "voice is temporarily unavailable")
      }
      return failure("invalid", "invalid input", {
        fields: toFieldErrors(result.issues),
      })
    }

    if (path === CLEAN_NAMES_PATH && deps.cleanNames !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const result = await cleanNamesRoute(
        deps.cleanNames,
        await readJson(request, CLEAN_NAMES_BODY_BYTES)
      )
      if (result.ok) return json(result.body)
      return failure("invalid", "invalid input", {
        fields: toFieldErrors(result.issues),
      })
    }

    if (path === ACCESS_TRY_PATH) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateAccessTryRequest(
        await readJson(request, MAX_TRY_BYTES)
      )
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      if (deps.tryAccess === undefined)
        return failure("busy", "the model is not ready")
      try {
        return json(await deps.tryAccess(validation.value, request.signal))
      } catch (error) {
        // The rules problem names a group the owner drew; the text itself is in no error.
        if (error instanceof AccessTryInvalid)
          return failure("invalid", "invalid rules", {
            fields: [{ field: "rules", message: error.message.slice(0, 200) }],
          })
        return failure("busy", "the model is not ready")
      }
    }

    if (path === ROUTINES_PATH && deps.routines !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      return json(await deps.routines.state())
    }

    if (
      (path === ROUTINE_TRY_PATH || path === ROUTINE_DRAFT_PATH) &&
      deps.routines !== undefined
    ) {
      if (method !== "POST") return notAllowed("POST")
      const route =
        path === ROUTINE_TRY_PATH ? routineTryRoute : routineDraftRoute
      const result = await route(
        deps.routines,
        await readJson(request, MAX_TRY_BYTES),
        request.signal
      )
      if (result.ok) return json(result.body)
      if (result.code === "busy")
        return failure("busy", "the model is not ready")
      return failure("invalid", "invalid input", {
        fields: toFieldErrors(result.issues),
      })
    }

    if (path === PASSWORD_NOTICE_PATH && deps.documents !== undefined) {
      if (method === "GET") {
        const id = url.searchParams.get("id")
        const notice =
          id === null
            ? passwordNotice(deps.documents.db)
            : passwordItem(deps.documents.db, id)
        return notice === undefined
          ? failure("not_found", "no password was found in this item")
          : json(notice)
      }
      if (method !== "POST") return notAllowed("GET", "POST")
      const validation = validatePasswordNoticeAnswer(await readJson(request))
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      if (
        validation.value.documentId !== undefined &&
        validation.value.answer !== "seen"
      )
        return failure("invalid", "invalid input", {
          fields: [{ field: "documentId", message: "only goes with seen" }],
        })
      return json(
        await answerPasswordNotice(
          deps.documents.db,
          validation.value,
          deps.now?.() ?? new Date()
        )
      )
    }

    if (path === PASSWORD_TIDY_PATH && deps.mail !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validatePasswordTidyRequest(await readJson(request))
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      const result = await passwordTidyRoute(deps.mail, validation.value)
      if (result.ok) return json(result.body, 201)
      return failure(result.code, result.message)
    }

    if (path === REPLY_DRAFT_PATH && deps.draftReply !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateCoreApiReplyDraftRequest(
        await readJson(request)
      )
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      let result: ReplyDraftResult
      try {
        result = await deps.draftReply(validation.value, role)
      } catch (error) {
        if (error instanceof GateUnavailableError) throw error
        return failure("busy", "drafting is temporarily unavailable")
      }
      if (result.ok) return json(result.body, result.status)
      const { code, message, fields, live } = result
      return failure(code, message, {
        ...(fields === undefined ? {} : { fields }),
        ...(live === undefined ? {} : { live }),
      })
    }

    // Preparations are made only with a local model, like the drafts.
    if (
      path === PREPARED_REPLIES_PATH &&
      deps.draftReply !== undefined &&
      deps.documents !== undefined
    ) {
      if (method !== "GET") return notAllowed("GET")
      const result = preparedRepliesRoute(
        deps.documents.db,
        url.searchParams,
        new Date()
      )
      if (result.ok) return json(result.body)
      return failure(result.code, result.message, { fields: result.fields })
    }

    if (path === PROPOSALS_PATH && deps.proposeFromText !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateCoreApiProposalRequest(await readJson(request))
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      let outcome: ProposalOutcome
      try {
        const { text, connector, picks, spoken = false } = validation.value
        outcome = await deps.proposeFromText(
          text,
          { ...(connector === undefined ? {} : { connector }), ...picks },
          { spoken, role }
        )
      } catch (error) {
        if (error instanceof GateUnavailableError) throw error
        return failure("busy", "proposing is temporarily unavailable")
      }
      if (outcome.limited)
        return failure("rate_limited", "too many proposals this hour")
      if (outcome.unknownConnector)
        return failure("invalid", "invalid input", {
          fields: [
            { field: "connector", message: "not an enabled mail connector" },
          ],
        })
      return json(outcome.body)
    }

    if (path === CONFIRM_CARD_PATH && deps.confirmCard !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateCoreApiConfirmCardRequest(
        await readJson(request)
      )
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      const result = await deps.confirmCard(validation.value.extractionId)
      if (result.ok) return json(result.body, result.status)
      return failure(result.code, result.message)
    }

    if (path === "/intents" && deps.propose !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateGateIntentProposal(await readJson(request))
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      if (validation.value.origin !== "reactive") {
        return failure("invalid", "origin must be reactive", {
          fields: [{ field: "origin", message: "must be reactive" }],
        })
      }
      const intent = validateIntent(validation.value.intent)
      if (!intent.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(intent.errors),
        })
      }
      // Its groups and their names must be the ones core made, so only the catch-up proposes one.
      if (intent.value.kind === "email.sort") {
        return failure("invalid", "invalid input", {
          fields: [
            { field: "intent.kind", message: "is proposed by /catch-up/clear" },
          ],
        })
      }
      const proposal: IntentProposal = {
        ...validation.value,
        intent: intent.value,
        origin: "reactive",
        // Nothing a page sends here may run by itself, whatever the owner's rules let go.
        waits: true,
        sensitivity: "sensitive",
      }
      let result: GateProposeResult
      try {
        result = await deps.propose(proposal)
      } catch (error) {
        if (!(error instanceof GateRequestError)) throw error
        return error.status < 500
          ? failure("gate_refused", "the gate refused the proposal")
          : failure("gate_unavailable", "gate unavailable")
      }
      return json({ id: result.id, tier: result.tier, state: result.state })
    }

    if (path === "/obligations" && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = await listObligationsRoute(
        deps.documents.db,
        url.searchParams,
        deps.intentStatus
      )
      if (result.ok) return json(result.body)
      return failure(result.code, result.message, { fields: result.fields })
    }

    if (path === APPLE_TARGETS_PATH && deps.appleTargets !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      return json(await appleTargetsRoute(deps.appleTargets))
    }

    if (path === FILE_FOLDERS_PATH && deps.fileFolders !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = await fileFoldersRoute(deps.fileFolders, url.searchParams)
      if (result.ok) return json(result.body)
      return failure(result.code, result.message)
    }

    if (path === UPLOADS_PATH && deps.uploads !== undefined) {
      if (method === "GET") return json(uploadListRoute(deps.uploads))
      if (method !== "POST") return notAllowed("GET", "POST")
      const result = await uploadRoute(deps.uploads, request, url.searchParams)
      if (result.ok) return json(result.body, result.status)
      return failure(
        result.code,
        result.message,
        result.fields ? { fields: result.fields } : {}
      )
    }

    const uploadRemoveMatch = UPLOAD_REMOVE_PATH.exec(path)
    if (uploadRemoveMatch !== null && deps.uploads !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      if (!(await uploadRemoveRoute(deps.uploads, uploadRemoveMatch)))
        return failure("not_found", "no such upload")
      return new Response(null, {
        status: 204,
        headers: { "cache-control": "no-store" },
      })
    }

    if (path === COLLECTIONS_PATH && deps.collections !== undefined) {
      if (method === "GET") return json(collectionListRoute(deps.collections))
      if (method !== "POST") return notAllowed("GET", "POST")
      const validation = validateCoreApiCollectionRequest(
        await readJson(request)
      )
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      const result = await collectionCreateRoute(
        deps.collections,
        validation.value
      )
      if (result.ok) return json(result.body, result.status)
      return failure(
        result.code,
        result.message,
        result.fields ? { fields: result.fields } : {}
      )
    }

    const collectionMatch = COLLECTION_PATH.exec(path)
    const collectionMembersMatch = COLLECTION_MEMBERS_PATH.exec(path)
    if (
      (collectionMatch !== null || collectionMembersMatch !== null) &&
      deps.collections !== undefined
    ) {
      let id: string
      try {
        id = decodeURIComponent(
          (collectionMatch ?? collectionMembersMatch)?.[1] ?? ""
        )
      } catch {
        throw new HttpError("bad_request", "malformed collection id")
      }
      let result: Awaited<ReturnType<typeof collectionUpdateRoute>>
      if (collectionMatch !== null) {
        if (method !== "PATCH") return notAllowed("PATCH")
        const validation = validateCoreApiCollectionUpdate(
          await readJson(request)
        )
        if (!validation.ok) {
          return failure("invalid", "invalid input", {
            fields: toFieldErrors(validation.errors),
          })
        }
        result = await collectionUpdateRoute(
          deps.collections,
          id,
          validation.value
        )
      } else {
        if (method !== "PUT" && method !== "DELETE")
          return notAllowed("PUT", "DELETE")
        const validation = validateCoreApiCollectionMembersRequest(
          await readJson(request)
        )
        if (!validation.ok) {
          return failure("invalid", "invalid input", {
            fields: toFieldErrors(validation.errors),
          })
        }
        result = await collectionMembersRoute(
          deps.collections,
          id,
          method === "PUT" ? "add" : "remove",
          validation.value
        )
      }
      if (result.ok) return json(result.body, result.status)
      return failure(
        result.code,
        result.message,
        result.fields ? { fields: result.fields } : {}
      )
    }

    const memoryUndo = MEMORY_UNDO_PATH.exec(path)
    if (memoryUndo !== null && deps.memories !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateCoreApiMemoryUndo(await readJson(request))
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      const refused = await memoryUndoRoute(
        deps.memories,
        memoryUndo[1] ?? "",
        validation.value
      )
      if (refused !== undefined) return failure(refused.code, refused.message)
      return new Response(null, {
        status: 204,
        headers: { "cache-control": "no-store" },
      })
    }

    const memoryMatch = MEMORY_PATH.exec(path)
    if (
      (path === MEMORIES_PATH || memoryMatch !== null) &&
      deps.memories !== undefined
    ) {
      const { memories } = deps
      const id = memoryMatch?.[1]
      const refuse = (errors: readonly string[]): Response =>
        failure("invalid", "invalid input", { fields: toFieldErrors(errors) })
      let result: MemoryRouteResult
      if (id === undefined) {
        if (method === "GET") return json(memoryListRoute(memories))
        if (method !== "POST") return notAllowed("GET", "POST")
        const asked = validateCoreApiMemoryRequest(await readJson(request))
        if (!asked.ok) return refuse(asked.errors)
        result = await memoryCreateRoute(memories, asked.value)
      } else if (method === "DELETE") {
        const asked = validateCoreApiMemoryDelete(await readJson(request))
        if (!asked.ok) return refuse(asked.errors)
        const refused = await memoryDeleteRoute(memories, id, asked.value)
        if (refused !== undefined) return failure(refused.code, refused.message)
        return new Response(null, {
          status: 204,
          headers: { "cache-control": "no-store" },
        })
      } else {
        if (method !== "PATCH") return notAllowed("PATCH", "DELETE")
        const asked = validateCoreApiMemoryChange(await readJson(request))
        if (!asked.ok) return refuse(asked.errors)
        result = await memoryChangeRoute(memories, id, asked.value)
      }
      if (result.ok) return json(result.body, result.status)
      return failure(
        result.code,
        result.message,
        result.fields ? { fields: result.fields } : {}
      )
    }

    if (
      path === CONVERSATION_LIST_PATH &&
      deps.collections !== undefined &&
      deps.conversations !== undefined
    ) {
      if (method === "POST") {
        const validation = validateCoreApiConversationCreate(
          await readJson(request)
        )
        if (!validation.ok) {
          return failure("invalid", "invalid input", {
            fields: toFieldErrors(validation.errors),
          })
        }
        const created = await conversationCreateRoute(
          { ...deps.collections, conversations: deps.conversations },
          validation.value
        )
        if (created.ok) return json(created.body, 201)
        return failure(created.code, created.message)
      }
      if (method !== "GET") return notAllowed("GET", "POST")
      const result = conversationListRoute(deps.collections, url.searchParams)
      if (result.ok) {
        deps.onOpened?.()
        return json(result.body)
      }
      return failure(result.code, result.message, { fields: result.fields })
    }

    if (path === TRANSACTIONS_PATH && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = listTransactionsRoute(deps.documents.db, url.searchParams)
      if (result.ok) return json(result.body)
      return failure(result.code, result.message, { fields: result.fields })
    }

    const obligationMatch = OBLIGATION_CHANGE_PATH.exec(path)
    if (obligationMatch && deps.obligations !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const result = await changeObligation(
        deps.obligations,
        obligationMatch,
        await readJson(request)
      )
      if (result.ok) return json(result.body)
      return failure(
        result.code,
        result.message,
        result.fields ? { fields: result.fields } : {}
      )
    }

    if (path === "/entity-assignments") {
      if (method === "GET") {
        const body: CoreApiAssignmentList = {
          assignments: await profile.listAssignments(),
        }
        return json(body)
      }
      if (method === "PUT") {
        const body: ProfileAccountAssignment = await profile.assignAccount(
          await readJson(request)
        )
        return json(body)
      }
      if (method === "DELETE") {
        const connector = url.searchParams.get("connector")
        const accountRef = url.searchParams.get("accountRef")
        if (!connector || !accountRef) {
          return failure("invalid", "invalid input", {
            fields: [
              ...(connector
                ? []
                : [{ field: "connector", message: "required" }]),
              ...(accountRef
                ? []
                : [{ field: "accountRef", message: "required" }]),
            ],
          })
        }
        if (!(await profile.unassignAccount(connector, accountRef))) {
          return failure("not_found", "no such assignment")
        }
        return new Response(null, { status: 204 })
      }
      return notAllowed("GET", "PUT", "DELETE")
    }

    const typeMatch = DOCUMENT_TYPE_PATH.exec(path)
    if (typeMatch !== null && deps.documents !== undefined) {
      if (method !== "PUT") return notAllowed("PUT")
      const result = await setOwnerDocumentType(
        deps.documents,
        typeMatch,
        await readJson(request)
      )
      if (result.ok) return json(result.body)
      const { code, message, fields } = result
      return failure(code, message, fields ? { fields } : {})
    }

    if (path === "/today/due-soon" && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const timezone = (await profile.getProfile())?.timezone ?? null
      const result = dueSoonRoute(
        deps.documents.db,
        url.searchParams,
        timezone,
        deps.now?.() ?? new Date()
      )
      if (result.ok) return json(result.body)
      return failure(result.code, result.message, { fields: result.fields })
    }

    if (path === TODAY_EVENTS_PATH && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const timezone = await ownersTimezone(profile)
      // Health is context, not the answer: when the gate cannot report it the events still show.
      let connectors: GateConnectorHealth["connectors"] = []
      try {
        connectors = (await deps.connectorHealth?.()) ?? []
      } catch {
        // No health to read: report the calendar as available.
      }
      const result = todayEventsRoute(
        deps.documents.db,
        url.searchParams,
        timezone,
        deps.now?.() ?? new Date(),
        appleCalendarCause(connectors)
      )
      if (result.ok) return json(result.body)
      return failure(result.code, result.message, { fields: result.fields })
    }

    const briefMatch = BRIEF_PATH.exec(path)
    if (briefMatch !== null && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = await briefRoute(
        deps.documents.db,
        briefMatch,
        deps.pendingApprovals
      )
      if (result.ok) return json(result.body)
      return failure(result.code, result.message)
    }

    if (path === MAIL_PATH && deps.mail !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const timezone = await ownersTimezone(profile)
      const result = await mailListRoute(
        deps.mail,
        url.searchParams,
        deps.now?.() ?? new Date(),
        timezone
      )
      if (result.ok) return json(result.body)
      return failure(result.code, result.message, { fields: result.fields })
    }

    if (path === MAIL_COUNT_PATH && deps.mail !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      return json(mailCountRoute(deps.mail.db, deps.now?.() ?? new Date()))
    }

    if (path === MAIL_THREAD_PATH && deps.mail !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = mailThreadRoute(deps.mail, url.searchParams)
      if (!result.ok)
        return failure(result.code, result.message, { fields: result.fields })
      await deps.documents?.accessAudit?.recordDocumentOpen({
        documentSha256: url.searchParams.get("doc") ?? "",
      })
      return json(result.body)
    }

    if (path === MAIL_SENDERS_PATH && deps.mail !== undefined) {
      if (method !== "PUT") return notAllowed("PUT")
      const validation = validateCoreApiMailSenderRequest(
        await readJson(request)
      )
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      const result = await mailSendersRoute(
        deps.mail,
        validation.value,
        deps.now?.() ?? new Date()
      )
      if (result.ok) return json(result.body)
      return failure(result.code, result.message, { fields: result.fields })
    }

    if (path === MAIL_ARCHIVE_PATH && deps.mail !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateCoreApiMailArchiveRequest(
        await readJson(request)
      )
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      const result = await mailArchiveRoute(deps.mail, validation.value.address)
      if (result.ok) return json(result.body, 201)
      return failure(result.code, result.message)
    }

    if (path === TEXTS_WAITING_PATH && deps.texts !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      return json(
        await textsWaitingRoute(deps.texts, deps.now?.() ?? new Date())
      )
    }

    if (path === TEXTS_CLEAR_PATH && deps.texts !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const validation = validateCoreApiTextsClearRequest(
        await readJson(request)
      )
      if (!validation.ok) {
        return failure("invalid", "invalid input", {
          fields: toFieldErrors(validation.errors),
        })
      }
      return json(
        await textsClearRoute(
          deps.texts,
          validation.value,
          deps.now?.() ?? new Date()
        )
      )
    }

    if (deps.catchUp !== undefined) {
      const answer = await catchUpRoute(
        deps.catchUp,
        {
          method,
          path,
          params: url.searchParams,
          json: () => readJson(request),
        },
        deps.now?.() ?? new Date()
      )
      if (answer !== undefined) {
        if (answer.ok) return json(answer.body, answer.status)
        if (answer.allow !== undefined) return notAllowed(...answer.allow)
        if (answer.issues !== undefined)
          return failure("invalid", "invalid input", {
            fields: toFieldErrors(answer.issues),
          })
        return failure(
          answer.code,
          answer.message,
          answer.fields === undefined ? {} : { fields: answer.fields }
        )
      }
    }

    const mailSignalsMatch = MAIL_SIGNALS_PATH.exec(path)
    if (mailSignalsMatch !== null && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = mailSignalsRoute(deps.documents.db, mailSignalsMatch)
      if (result.ok) return json(result.body)
      return failure(result.code, result.message)
    }

    if (path === THINGS_TODOS_PATH && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = thingsTodosRoute(deps.documents.db, url.searchParams)
      if (result.ok) return json(result.body)
      return failure(result.code, result.message)
    }

    if (path === CONVERSATION_SEARCH_PATH && deps.conversations !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = conversationSearchRoute(
        deps.conversations,
        url.searchParams
      )
      if (result.ok) return json(result.body)
      const { code, message, fields } = result
      return failure(code, message, fields ? { fields } : {})
    }

    const conversationGetMatch = CONVERSATION_GET_PATH.exec(path)
    if (
      conversationGetMatch !== null &&
      path !== CONVERSATION_SEARCH_PATH &&
      deps.conversations !== undefined
    ) {
      if (method !== "GET") return notAllowed("GET")
      const result = conversationGetRoute(
        deps.conversations,
        conversationGetMatch[1]
      )
      if (result.ok) return json(result.body)
      const { code, message } = result
      return failure(
        code,
        message,
        "fields" in result && result.fields ? { fields: result.fields } : {}
      )
    }

    const blobMatch = DOCUMENT_BLOB_PATH.exec(path)
    if (blobMatch !== null && deps.documents !== undefined) {
      if (method !== "GET") return notAllowed("GET")
      const result = documentBlobRoute(deps.documents.db, blobMatch[1]!)
      if (!result.ok) return failure(result.code, result.message)
      return new Response(new Uint8Array(result.buffer), {
        status: 200,
        headers: {
          "content-type": result.mime,
          "content-disposition": `attachment; filename="${blobMatch[1]}"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
        },
      })
    }

    const confirmMatch = /^\/extractions\/(\d+)\/confirm$/.exec(path)
    if (confirmMatch !== null && deps.documents !== undefined) {
      if (method !== "POST") return notAllowed("POST")
      const body = await readJson(request)
      const valid = validateCoreApiConfirmExtractionRequest(body)
      if (!valid.ok) {
        return failure("invalid", "invalid confirm extraction request", {
          fields: toFieldErrors(valid.errors),
        })
      }
      const { field, value, shown } = valid.value
      if (value === undefined && shown === undefined) {
        const message = "say which value is confirmed"
        return failure("invalid", message, {
          fields: [{ field: "shown", message }],
        })
      }
      try {
        const result = await confirmExtractionField(deps.documents.db, {
          extractionId: Number(confirmMatch[1]),
          field,
          value,
          shown,
          threshold: deps.documents.threshold,
        })
        return json(result)
      } catch (error) {
        if (error instanceof LedgerError) {
          if (error.code === "extraction_not_found") {
            return failure("not_found", error.message)
          }
          if (error.code === "invalid_value") {
            return failure("invalid", error.message, {
              fields: [{ field: "value", message: error.message }],
            })
          }
          if (error.code === "value_changed") {
            return failure("value_changed", error.message)
          }
          return failure("bad_request", error.message)
        }
        throw error
      }
    }

    if (deps.documents !== undefined) {
      const result = documentsRoute(
        method,
        path,
        url.searchParams,
        deps.documents
      )
      if (result !== null) {
        if (result.ok) {
          if (
            "lines" in result.body &&
            deps.documents.accessAudit !== undefined
          ) {
            await deps.documents.accessAudit.recordDocumentOpen({
              documentSha256: result.body.document.sha256,
            })
          }
          return json(result.body)
        }
        if (result.code === "method_not_allowed") return notAllowed("GET")
        const { code, message, fields } = result
        return failure(code, message, fields ? { fields } : {})
      }
    }

    return failure("not_found", "no such route")
  }

  return async (request) => {
    try {
      return await enter(request)
    } catch (error) {
      if (error instanceof ProfileError) return profileFailure(error)
      if (error instanceof HttpError) return failure(error.code, error.message)
      if (error instanceof GateUnavailableError) {
        const { code, message } = gateError(error)
        return failure(code, message)
      }
      // Unexpected: say nothing about the cause, since it may quote stored values.
      return failure("internal", "internal error")
    }
  }
}
