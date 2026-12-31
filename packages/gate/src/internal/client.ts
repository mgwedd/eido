import type {
  GateFileRoots,
  GateProtonDriveContent,
  GateProtonDriveFolders,
  GateProtonDriveListing,
  GateLocalFileRequest,
  GateFileHelperResponse,
  GateRoutineAlertRequest,
  GateRoutineCheck,
  GateRoutineCheckRequest,
  GateRoutineInForce,
  GateRoutineProposeRequest,
} from "@eido/schemas"
import { request as httpRequest } from "node:http"
import { currentTrace } from "./trace"
import {
  TRACE_HEADER,
  validateGateApiError,
  validateGateAppleCalendarList,
  validateGateAppleEventList,
  validateGateAppleReminderList,
  validateGateFileRoots,
  validateGateProtonDriveContent,
  validateGateProtonDriveFolders,
  validateGateProtonDriveListing,
  validateGateFileHelperResponse,
  validateGateAuditRecordResult,
  validateGateConnectorHealth,
  validateGateGoogleConnectFlow,
  validateGateGoogleConnectStarted,
  validateGateAssistantLink,
  validateGateEnrolmentCode,
  validateGateIntentHistory,
  validateGateIntentStatus,
  validateGateMailEntries,
  validateGateMailFlagList,
  validateGateMailFolderList,
  validateGateMailFolderState,
  validateGateMailMessagePage,
  validateGateMailSortListSaved,
  validateGateMessagesPeople,
  validateGateMessagesPresent,
  validateGateMessagesSyncPage,
  validateGatePasskeyList,
  validateGatePendingIntentList,
  validateGateProposeRefusal,
  validateGateProposeResult,
  validateGateRoutineCheck,
  validateGateRoutineList,
  validateGateInferenceCapabilities,
  validateGateSettingsModels,
  validateGateSettingsStack,
  validateGateSettingsTools,
  validateGateSettingsView,
  validateGateThingsAreaList,
  validateGateThingsProjectItem,
  validateGateThingsProjectList,
  validateGateThingsTagList,
  validateGateThingsTodoItem,
  validateGateThingsTodoList,
  validateGateWebSessionKey,
  validateGateWebSessionLive,
} from "@eido/schemas"
import type {
  Fact,
  GateAppleCalendarList,
  GateAppleEventList,
  GateAppleReminderList,
  GateAuditRecordRequest,
  GateAuditRecordResult,
  GateConnectorHealth,
  GateGoogleConnectFlow,
  GateGoogleConnectLocalRequest,
  GateGoogleConnectStarted,
  GateAssistantLink,
  GateEnrolmentCode,
  GateIntentHistory,
  GateIntentProposal,
  GateIntentStatus,
  GateMailEntries,
  GateMailFlagList,
  GateMailFolderState,
  GateMailSortList,
  GateMailSortListSaved,
  GateMessagesPeople,
  GateMessagesPresent,
  GateMessagesPresentRequest,
  GateMessagesSyncPage,
  GateMessagesSyncRequest,
  GatePasskeyList,
  GatePendingIntentList,
  GateProposeResult,
  GateInferenceCapabilities,
  GateSettingsModels,
  GateSettingsStack,
  GateSettingsTools,
  GateSettingsView,
  GateToolCallAuditRequest,
  GateWebSessionKey,
  GateWebSessionLive,
  GateThingsAreaItem,
  GateThingsProjectItem,
  GateThingsTodoItem,
  ValidationResult,
} from "@eido/schemas"

// The data plane's only way into the gate: HTTP over the gate's data-plane socket. Every
// response is parsed with its schema; nothing is cast. When the gate cannot be reached the
// call rejects with GateUnavailableError: nothing is queued and nothing silently succeeds.

/** The gate could not be reached (socket missing, refused, or no answer in time). */
export class GateUnavailableError extends Error {
  override readonly name: string = "GateUnavailableError"
}

/**
 * A proposal was sent and its answer never came, or could not be read: the gate may have stored it,
 * and may have run it. Proposing it again could make a second change.
 */
export class GateUnconfirmedError extends GateUnavailableError {
  override readonly name = "GateUnconfirmedError"
}

/** No answer to a request that had gone out: the gate may have acted on it. */
class NoAnswerError extends GateUnavailableError {}

/** The gate answered and refused the request, or answered with a body outside the contract. */
export class GateRequestError extends Error {
  override readonly name = "GateRequestError"
  readonly status: number
  readonly code: string
  /** Field paths and reasons for a 422 invalid_payload; never payload values. */
  readonly errors: readonly string[]
  // Plain fields, not parameter properties: Node runs this file with type stripping only.
  constructor(
    status: number,
    code: string,
    message: string,
    errors: readonly string[] = []
  ) {
    super(message)
    this.status = status
    this.code = code
    this.errors = errors
  }
}

export type IntentClientOptions = {
  socketPath: string
  /** Per-call limit; default 2 s, and `PROPOSE_TIMEOUT_MS` for a proposal. */
  timeoutMs?: number
}

/**
 * A GateIntentProposal whose intent may be a typed Intent or unchecked model output; the gate
 * validates it either way.
 */
export type IntentProposal = Omit<GateIntentProposal, "intent"> & {
  intent: object
}

export type IntentClient = {
  /**
   * Resolves for a stored intent, including one policy refused (state rejected). A change the
   * owner's rules let run by itself has run by then. With a `requestKey`, proposing the same thing
   * again after a lost answer resolves with that intent. GateUnconfirmedError when it is not known
   * whether the gate has the proposal; a plain GateUnavailableError when it certainly does not.
   */
  propose: (proposal: IntentProposal) => Promise<GateProposeResult>
  /** Creates a fresh approval-tier restore proposal from an executed Gmail trash receipt. */
  restoreTrash: (trashIntentId: string) => Promise<GateProposeResult>
  status: (id: string) => Promise<GateIntentStatus>
  history: (id: string) => Promise<GateIntentHistory["entries"]>
  listPending: () => Promise<GatePendingIntentList["intents"]>
  /** Health projection from the gate's control database; contains no manifests or secrets. */
  getConnectorHealth: () => Promise<GateConnectorHealth["connectors"]>
}

export type AuditClient = {
  /**
   * Appends one hash-only audit.profile.* (#181), audit.ledger.* (#104) or audit.access.* (#322) row to the gate's
   * audit log. Resolves once the row is written; rejects with GateRequestError when the gate refuses the entry and with
   * GateUnavailableError when the gate cannot be reached, so the caller can roll back.
   */
  record: (entry: GateAuditRecordRequest) => Promise<GateAuditRecordResult>
}

export type Answer = { status: number; body: unknown }

const DEFAULT_TIMEOUT_MS = 2000
/**
 * For what names up to 20,000 messages: the gate checks and hashes the list, and holds each sender
 * on it to the owner's rules, before it answers.
 */
const SORT_TIMEOUT_MS = 30_000

/**
 * The gate runs what the owner's rules let go before it answers a proposal. Above the longest such
 * run: a Things change is three scripts (the item before, the change, the item after), each with
 * its own wait on the session bridge. A text (45 s) and an inbox clearing (30 s) take less.
 */
export const PROPOSE_TIMEOUT_MS = 120_000

export function call(
  options: Required<IntentClientOptions> & { signal?: AbortSignal },
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<Answer> {
  const text = body === undefined ? undefined : JSON.stringify(body)
  const trace = currentTrace()
  return new Promise((resolve, reject) => {
    let connected = false
    const unavailable = () =>
      reject(
        connected
          ? new NoAnswerError("the gate is not reachable")
          : new GateUnavailableError("the gate is not reachable")
      )
    const request = httpRequest(
      {
        socketPath: options.socketPath,
        path,
        method,
        signal:
          options.signal === undefined
            ? AbortSignal.timeout(options.timeoutMs)
            : AbortSignal.any([
                AbortSignal.timeout(options.timeoutMs),
                options.signal,
              ]),
        headers: {
          ...(trace === null ? {} : { [TRACE_HEADER]: trace }),
          ...(text === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(text),
              }),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("error", unavailable)
        response.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8")
          let parsed: unknown
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = undefined
          }
          resolve({ status: response.statusCode ?? 0, body: parsed })
        })
      }
    )
    request.on("error", unavailable)
    request.on("socket", (socket) => {
      // A kept-alive socket is connected already.
      if (socket.connecting)
        socket.once("connect", () => {
          connected = true
        })
      else connected = true
    })
    request.end(text)
  })
}

function badResponse(status: number, what: string): GateRequestError {
  return new GateRequestError(
    status,
    "bad_response",
    `the gate's response is not a ${what}`
  )
}

export function refusal(answer: Answer): GateRequestError {
  const error = validateGateApiError(answer.body)
  return error.ok
    ? new GateRequestError(answer.status, error.value.code, error.value.message)
    : badResponse(answer.status, "GateApiError")
}

export function expect<T>(
  answer: Answer,
  statuses: readonly number[],
  validate: (value: unknown) => ValidationResult<T>,
  what: string
): T {
  if (!statuses.includes(answer.status)) throw refusal(answer)
  const result = validate(answer.body)
  if (!result.ok) throw badResponse(answer.status, what)
  return result.value
}

/** The error for a 422: the intent does not match its schema, with the paths and reasons. */
function invalidIntent(answer: Answer): GateRequestError {
  const refused = validateGateProposeRefusal(answer.body)
  return refused.ok
    ? new GateRequestError(
        422,
        refused.value.code,
        "the intent does not match its schema",
        refused.value.errors
      )
    : badResponse(422, "GateProposeRefusal")
}

const intentPath = (id: string) => `/intents/${encodeURIComponent(id)}`

/**
 * Sends one proposal. 200 (stored before under its request key), 201 and 403 say what the gate
 * stored, and any other status that it stored nothing. A 200 or 201 that cannot be read and no
 * answer at all say neither.
 */
async function sendProposal(
  options: Required<IntentClientOptions>,
  proposal: IntentProposal
): Promise<Answer> {
  const unconfirmed = () =>
    new GateUnconfirmedError("the gate did not confirm the proposal")
  let answer: Answer
  try {
    answer = await call(options, "POST", "/intents", proposal)
  } catch (error) {
    throw error instanceof NoAnswerError ? unconfirmed() : error
  }
  if (
    (answer.status === 200 || answer.status === 201) &&
    !validateGateProposeResult(answer.body).ok
  )
    throw unconfirmed()
  return answer
}

/** A client for the gate's data-plane listener at `socketPath`. */
export function createIntentClient(options: IntentClientOptions): IntentClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  return {
    propose: async (proposal) => {
      const answer = await sendProposal(
        {
          socketPath: options.socketPath,
          timeoutMs: options.timeoutMs ?? PROPOSE_TIMEOUT_MS,
        },
        proposal
      )
      if (answer.status === 422) throw invalidIntent(answer)
      return expect(
        answer,
        [200, 201, 403],
        validateGateProposeResult,
        "GateProposeResult"
      )
    },
    restoreTrash: async (trashIntentId) =>
      expect(
        await call(
          resolved,
          "POST",
          `${intentPath(trashIntentId)}/restore`,
          {}
        ),
        [201],
        validateGateProposeResult,
        "GateProposeResult"
      ),
    status: async (id) =>
      expect(
        await call(resolved, "GET", intentPath(id)),
        [200],
        validateGateIntentStatus,
        "GateIntentStatus"
      ),
    history: async (id) =>
      expect(
        await call(resolved, "GET", `${intentPath(id)}/history`),
        [200],
        validateGateIntentHistory,
        "GateIntentHistory"
      ).entries,
    listPending: async () =>
      expect(
        await call(resolved, "GET", "/intents?state=pending"),
        [200],
        validateGatePendingIntentList,
        "GatePendingIntentList"
      ).intents,
    getConnectorHealth: async () =>
      expect(
        await call(resolved, "GET", "/connector-health"),
        [200],
        validateGateConnectorHealth,
        "GateConnectorHealth"
      ).connectors,
  }
}

/**
 * Core's view of the routines (ADR 0028): the ones in force, what a step would come to, and one step
 * or alert of a run. `propose` answers with the same intent when a step is asked for again. It
 * rejects with a GateRequestError whose `code` says why a step was not proposed, in the words of
 * RoutineWhy (`rules`, `connection`, `account`, `stopped`, `limit`, `failed`), or is
 * `invalid_payload` with `errors` for a change the model wrote that is not a valid one; `check`
 * rejects with that one too. Nothing here can store, change or start a routine.
 */
export type RoutineClient = {
  list: () => Promise<GateRoutineInForce[]>
  check: (request: GateRoutineCheckRequest) => Promise<GateRoutineCheck>
  propose: (
    routineId: string,
    request: GateRoutineProposeRequest
  ) => Promise<GateProposeResult>
  /** One alert for each run and kind: sent again, it is not. */
  alert: (routineId: string, request: GateRoutineAlertRequest) => Promise<void>
}

/** `propose` waits for a to-do that is added without asking: longer than the gate gives its script. */
const ROUTINE_TIMEOUT_MS = 60_000

export function createRoutineClient(
  options: IntentClientOptions
): RoutineClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? ROUTINE_TIMEOUT_MS,
  }
  const routinePath = (id: string, what: "propose" | "alert") =>
    `/routines/${encodeURIComponent(id)}/${what}`
  return {
    list: async () =>
      expect(
        await call(resolved, "GET", "/routines"),
        [200],
        validateGateRoutineList,
        "GateRoutineList"
      ).routines,
    check: async (request) => {
      const answer = await call(resolved, "POST", "/routines/check", request)
      if (answer.status === 422) throw invalidIntent(answer)
      return expect(answer, [200], validateGateRoutineCheck, "GateRoutineCheck")
    },
    propose: async (routineId, request) => {
      const answer = await call(
        resolved,
        "POST",
        routinePath(routineId, "propose"),
        request
      )
      if (answer.status === 422) throw invalidIntent(answer)
      return expect(
        answer,
        [200, 201],
        validateGateProposeResult,
        "GateProposeResult"
      )
    },
    alert: async (routineId, request) => {
      const answer = await call(
        resolved,
        "POST",
        routinePath(routineId, "alert"),
        request
      )
      if (answer.status !== 200) throw refusal(answer)
    },
  }
}

/** A client for POST /audit on the gate's data-plane listener at `socketPath`. */
export function createAuditClient(options: IntentClientOptions): AuditClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  return {
    record: async (entry) =>
      expect(
        await call(resolved, "POST", "/audit", entry),
        [201],
        validateGateAuditRecordResult,
        "GateAuditRecordResult"
      ),
  }
}

/** Tells the gate how core's own syncs are going, for the setup and the doctor (ADR 0029). */
export type HealthClient = { report: (facts: readonly Fact[]) => Promise<void> }

export function createHealthClient(options: IntentClientOptions): HealthClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  return {
    report: async (facts) => {
      const answer = await call(resolved, "POST", "/health/facts", { facts })
      if (answer.status !== 200) throw refusal(answer)
    },
  }
}

/**
 * Core's view of Proton mail through the gate (#195): it matches core's ProtonMailSource. A call
 * rejects with GateRequestError whose `code` is handshake_failed or auth_failed when Bridge
 * refused the connection or the password, with GateRequestError status 503 and code
 * `unavailable` when the gate is already reading mail (wait before asking again; the gate sends
 * Retry-After), and with GateUnavailableError when the gate cannot be reached.
 */
export type ProtonMailClient = {
  listFolders: () => Promise<string[]>
  folderState: (folder: string) => Promise<GateMailFolderState>
  /** Raw messages and UIDs skipped for size; the gate caps `limit` at 100. */
  fetchRaw: (
    folder: string,
    fromUid: number,
    limit: number
  ) => Promise<{
    messages: { uid: number; raw: Uint8Array }[]
    skipped: number[]
  }>
  /** Message-IDs and read state since a `YYYY-MM-DD` day, newest first; the gate caps the list. */
  listFlags: (folder: string, since: string) => Promise<GateMailFlagList>
  /** Who and where, for the messages of a folder from a UID on; the gate caps `limit` at 500. */
  listEntries: (
    folder: string,
    fromUid: number,
    limit: number
  ) => Promise<GateMailEntries>
}

// Above the gate's own waits on Bridge, so the client never gives up on a read the gate is still
// waiting on (#914). A page can carry 32 MiB that Bridge has to read first.
const PROTON_TIMEOUT_MS = 60_000

const folderPath = (folder: string) =>
  `/mail/proton/folders/${encodeURIComponent(folder)}`

/** A client for the Proton mail read routes on the gate's data-plane listener at `socketPath`. */
export function createProtonMailClient(
  options: IntentClientOptions
): ProtonMailClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? PROTON_TIMEOUT_MS,
  }
  return {
    listFolders: async () =>
      expect(
        await call(resolved, "GET", "/mail/proton/folders"),
        [200],
        validateGateMailFolderList,
        "GateMailFolderList"
      ).folders,
    folderState: async (folder) =>
      expect(
        await call(resolved, "GET", `${folderPath(folder)}/state`),
        [200],
        validateGateMailFolderState,
        "GateMailFolderState"
      ),
    fetchRaw: async (folder, fromUid, limit) => {
      const query = new URLSearchParams({
        fromUid: String(fromUid),
        limit: String(limit),
      })
      const page = expect(
        await call(
          resolved,
          "GET",
          `${folderPath(folder)}/messages?${query.toString()}`
        ),
        [200],
        validateGateMailMessagePage,
        "GateMailMessagePage"
      )
      return {
        messages: page.messages.map((message) => ({
          uid: message.uid,
          raw: new Uint8Array(Buffer.from(message.raw, "base64")),
        })),
        skipped: page.skipped,
      }
    },
    listFlags: async (folder, since) =>
      expect(
        await call(
          resolved,
          "GET",
          `${folderPath(folder)}/flags?${new URLSearchParams({ since }).toString()}`
        ),
        [200],
        validateGateMailFlagList,
        "GateMailFlagList"
      ),
    listEntries: async (folder, fromUid, limit) => {
      const query = new URLSearchParams({
        fromUid: String(fromUid),
        limit: String(limit),
      })
      return expect(
        await call(
          resolved,
          "GET",
          `${folderPath(folder)}/entries?${query.toString()}`
        ),
        [200],
        validateGateMailEntries,
        "GateMailEntries"
      )
    },
  }
}

/** Hands the gate the messages an `email.sort` names; the intent then names the list by its hash. */
export type MailSortClient = {
  saveList: (list: GateMailSortList) => Promise<GateMailSortListSaved>
}

/** A client for POST /mail/sort/lists on the gate's data-plane listener at `socketPath`. */
export function createMailSortClient(
  options: IntentClientOptions
): MailSortClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? SORT_TIMEOUT_MS,
  }
  return {
    saveList: async (list) =>
      expect(
        await call(resolved, "POST", "/mail/sort/lists", list),
        [200, 201],
        validateGateMailSortListSaved,
        "GateMailSortListSaved"
      ),
  }
}

export interface ThingsClient {
  listTodos: (listName: string) => Promise<GateThingsTodoItem[]>
  listByDeadline: (daysAhead: number) => Promise<GateThingsTodoItem[]>
  getItem: (id: string) => Promise<GateThingsTodoItem | GateThingsProjectItem>
  listProjects: (area?: string) => Promise<GateThingsProjectItem[]>
  listAreas: () => Promise<GateThingsAreaItem[]>
  listTags: () => Promise<string[]>
}

/**
 * A client for the Things read routes on the gate's data-plane listener at `socketPath`. The default
 * call limit is above the gate's wait on the script (BRIDGE_SCRIPT_TIMEOUT_MS) and above a list
 * read with its wait for a turn (LIST_BUDGET_MS), so a long list the gate is still reading is not
 * reported failed (#914).
 */
export function createThingsClient(options: IntentClientOptions): ThingsClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? 60_000,
  }
  return {
    listTodos: async (listName: string) =>
      expect(
        await call(
          resolved,
          "GET",
          `/things/lists/${encodeURIComponent(listName)}`
        ),
        [200],
        validateGateThingsTodoList,
        "GateThingsTodoList"
      ).items,
    listByDeadline: async (daysAhead: number) =>
      expect(
        await call(
          resolved,
          "GET",
          `/things/lists/deadline?daysAhead=${encodeURIComponent(String(daysAhead))}`
        ),
        [200],
        validateGateThingsTodoList,
        "GateThingsTodoList"
      ).items,
    getItem: async (id: string) =>
      expect(
        await call(resolved, "GET", `/things/items/${encodeURIComponent(id)}`),
        [200],
        (val): ValidationResult<GateThingsTodoItem | GateThingsProjectItem> => {
          const todoCheck = validateGateThingsTodoItem(val)
          if (todoCheck.ok) return todoCheck
          const projCheck = validateGateThingsProjectItem(val)
          if (projCheck.ok) return projCheck
          return {
            ok: false,
            errors: [...todoCheck.errors, ...projCheck.errors],
          }
        },
        "GateThingsTodoItem | GateThingsProjectItem"
      ),
    listProjects: async (area?: string) =>
      expect(
        await call(
          resolved,
          "GET",
          `/things/projects${area ? `?area=${encodeURIComponent(area)}` : ""}`
        ),
        [200],
        validateGateThingsProjectList,
        "GateThingsProjectList"
      ).projects,
    listAreas: async () =>
      expect(
        await call(resolved, "GET", "/things/areas"),
        [200],
        validateGateThingsAreaList,
        "GateThingsAreaList"
      ).areas,
    listTags: async () =>
      expect(
        await call(resolved, "GET", "/things/tags"),
        [200],
        validateGateThingsTagList,
        "GateThingsTagList"
      ).tags,
  }
}

export interface MessagesClient {
  /** One page of the open conversations' messages since the request's cursor. */
  sync: (
    request: GateMessagesSyncRequest,
    opts?: { timeoutMs?: number }
  ) => Promise<GateMessagesSyncPage>
  /** The requested message guids that are still in an open conversation. */
  present: (request: GateMessagesPresentRequest) => Promise<GateMessagesPresent>
  /** Who is in each open conversation, with their Contacts names. */
  people: () => Promise<GateMessagesPeople>
}

/**
 * A client for the Messages read routes on the gate's data-plane listener at `socketPath`
 * (ADR 0017). The gate reads only conversations that the owner's signed choice opens.
 */
export function createMessagesClient(
  options: IntentClientOptions
): MessagesClient {
  // Longer than the gate's waits on the reader, 30 s for the conversations and 30 s for the
  // messages, so the client never gives up on a read the gate is still waiting on (#914).
  const timeoutMs = options.timeoutMs ?? 75_000
  return {
    sync: async (request, opts) =>
      expect(
        await call(
          {
            socketPath: options.socketPath,
            timeoutMs: opts?.timeoutMs ?? timeoutMs,
          },
          "POST",
          "/messages/sync",
          request
        ),
        [200],
        validateGateMessagesSyncPage,
        "GateMessagesSyncPage"
      ),
    present: async (request) =>
      expect(
        await call(
          { socketPath: options.socketPath, timeoutMs },
          "POST",
          "/messages/present",
          request
        ),
        [200],
        validateGateMessagesPresent,
        "GateMessagesPresent"
      ),
    people: async () =>
      expect(
        await call(
          { socketPath: options.socketPath, timeoutMs },
          "POST",
          "/messages/people",
          {}
        ),
        [200],
        validateGateMessagesPeople,
        "GateMessagesPeople"
      ),
  }
}

/**
 * Core's view of the settings the MCP settings toolkit may read (ADR 0015, #1163): content-free,
 * with no account, credential, error text or secret. `tools` is the owner-signed tool-limit table
 * (empty when none is signed). `stack` says which stack settings are set, with a value only for a
 * port, flag, count, time or fixed word (503 when the supervisor does not answer). `models` lists the
 * local model profiles by id, size and disk check, on the same terms. `inferenceCapabilities` is the
 * providers of AI models outside eido: whether each has a key (never the key), which of its models
 * eido asks, and the routes from before the access rules that ended. `webSessionKey` is the public key
 * that verifies the owner's `eido_web_session` cookie (#1330), and `webSessionLive` says whether the
 * session behind one still runs. `recordToolCall` appends one hash-only audit row per tool
 * call and rejects when the gate does not write it, so the caller can fail the call closed. Every call
 * rejects with GateRequestError on a refusal (503 when the stored limits do not verify) and with
 * GateUnavailableError when the gate cannot be reached.
 */
export type SettingsClient = {
  view: () => Promise<GateSettingsView>
  tools: () => Promise<GateSettingsTools>
  stack: () => Promise<GateSettingsStack>
  inferenceCapabilities: () => Promise<GateInferenceCapabilities>
  models: () => Promise<GateSettingsModels>
  webSessionKey: () => Promise<GateWebSessionKey>
  webSessionLive: (token: string) => Promise<GateWebSessionLive>
  recordToolCall: (
    entry: GateToolCallAuditRequest
  ) => Promise<GateAuditRecordResult>
}

export function createSettingsClient(
  options: IntentClientOptions
): SettingsClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  return {
    view: async () =>
      expect(
        await call(resolved, "GET", "/settings"),
        [200],
        validateGateSettingsView,
        "GateSettingsView"
      ),
    tools: async () =>
      expect(
        await call(resolved, "GET", "/settings/tools"),
        [200],
        validateGateSettingsTools,
        "GateSettingsTools"
      ),
    stack: async () =>
      expect(
        await call(resolved, "GET", "/settings/stack"),
        [200],
        validateGateSettingsStack,
        "GateSettingsStack"
      ),
    inferenceCapabilities: async () =>
      expect(
        await call(resolved, "GET", "/inference/capabilities"),
        [200],
        validateGateInferenceCapabilities,
        "GateInferenceCapabilities"
      ),
    models: async () =>
      expect(
        await call(resolved, "GET", "/settings/models"),
        [200],
        validateGateSettingsModels,
        "GateSettingsModels"
      ),
    webSessionKey: async () =>
      expect(
        await call(resolved, "GET", "/web-session/key"),
        [200],
        validateGateWebSessionKey,
        "GateWebSessionKey"
      ),
    webSessionLive: async (token) =>
      expect(
        await call(resolved, "POST", "/web-session/live", { token }),
        [200],
        validateGateWebSessionLive,
        "GateWebSessionLive"
      ),
    recordToolCall: async (entry) =>
      expect(
        await call(resolved, "POST", "/audit/tool-call", entry),
        [201],
        validateGateAuditRecordResult,
        "GateAuditRecordResult"
      ),
  }
}

/**
 * The owner's client for the gate's control socket (#78), used by the Mac-side `enrol-code`
 * command. The control socket is readable by the gate user only; core never gets this client.
 */
export function createEnrolmentClient(options: IntentClientOptions): {
  issueCode: () => Promise<GateEnrolmentCode>
} {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  return {
    issueCode: async () =>
      expect(
        await call(resolved, "POST", "/enrolment-codes"),
        [201],
        validateGateEnrolmentCode,
        "GateEnrolmentCode"
      ),
  }
}

/**
 * Rotates the remote assistant relay's agent token over the control socket (#1186), for the
 * Mac-side `assistant-link` command. The answer is the new token's SHA-256, never the token.
 */
export function createAssistantLinkClient(options: IntentClientOptions): {
  link: () => Promise<GateAssistantLink>
} {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  return {
    link: async () =>
      expect(
        await call(resolved, "POST", "/assistant/link-token"),
        [201],
        validateGateAssistantLink,
        "GateAssistantLink"
      ),
  }
}

/**
 * The owner's passkey client for the control socket (#419), used by the Mac-side `passkeys`
 * command. Revoking a passkey signs its phone out. This is the only way to revoke the last one.
 */
export function createPasskeyAdminClient(options: IntentClientOptions): {
  list: () => Promise<GatePasskeyList>
  revoke: (fingerprint: string) => Promise<GatePasskeyList>
} {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  return {
    list: async () =>
      expect(
        await call(resolved, "GET", "/passkeys"),
        [200],
        validateGatePasskeyList,
        "GatePasskeyList"
      ),
    revoke: async (fingerprint) =>
      expect(
        await call(resolved, "POST", "/passkeys/revoke", { fingerprint }),
        [200],
        validateGatePasskeyList,
        "GatePasskeyList"
      ),
  }
}

/** How long the gate may take to check a connector after a connect: a refresh and one read. */
const CONNECT_CHECK_TIMEOUT_MS = 60_000

/**
 * The `connect` command's client for the control socket (#98): connector health, and the check
 * the gate runs once a new credential is in the vault.
 */
export function createConnectClient(options: IntentClientOptions): {
  health: () => Promise<GateConnectorHealth>
  connected: (connector: string) => Promise<GateConnectorHealth>
  googleStart: (
    request: GateGoogleConnectLocalRequest
  ) => Promise<GateGoogleConnectStarted>
  googleFlow: (flow: string) => Promise<GateGoogleConnectFlow>
} {
  const quick = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  const slow = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? CONNECT_CHECK_TIMEOUT_MS,
  }
  return {
    health: async () =>
      expect(
        await call(quick, "GET", "/connector-health"),
        [200],
        validateGateConnectorHealth,
        "GateConnectorHealth"
      ),
    connected: async (connector) =>
      expect(
        await call(
          slow,
          "POST",
          `/connectors/${encodeURIComponent(connector)}/connected`
        ),
        [200],
        validateGateConnectorHealth,
        "GateConnectorHealth"
      ),
    googleStart: async (request) =>
      expect(
        await call(quick, "POST", "/connect/google/start", request),
        [200],
        validateGateGoogleConnectStarted,
        "GateGoogleConnectStarted"
      ),
    googleFlow: async (flow) =>
      expect(
        await call(
          quick,
          "GET",
          `/connect/google/flows/${encodeURIComponent(flow)}`
        ),
        [200],
        validateGateGoogleConnectFlow,
        "GateGoogleConnectFlow"
      ),
  }
}

export type FileClient = {
  roots(): Promise<GateFileRoots>
  perform(request: GateLocalFileRequest): Promise<GateFileHelperResponse>
}

/**
 * The default call limit is above the gate's file bridge wait (BRIDGE_TIMEOUT_MS, 55 s), so the
 * client never gives up on a call the gate is still waiting on (#914).
 */
export function createFileClient(options: IntentClientOptions): FileClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? 60_000,
  }
  return {
    roots: async () =>
      expect(
        await call(resolved, "GET", "/file-roots"),
        [200],
        validateGateFileRoots,
        "GateFileRoots"
      ),
    perform: async (request) =>
      expect(
        await call(resolved, "POST", "/files", request),
        [200],
        validateGateFileHelperResponse,
        "GateFileHelperResponse"
      ),
  }
}

/** Read-only access to the owner's signed Proton Drive folders (ADR 0022). */
export interface ProtonDriveClient {
  folders(): Promise<GateProtonDriveFolders>
  list(folder: string): Promise<GateProtonDriveListing>
  read(folder: string, file: string): Promise<GateProtonDriveContent>
}

/**
 * The default call limit is above the gate's own for a folder it has to open and list first
 * (`internal/proton-drive/reader.ts`), so a listing the gate still waits for is not given up on.
 */
export function createProtonDriveClient(
  options: IntentClientOptions
): ProtonDriveClient {
  const config = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? 9 * 60_000,
  }
  return {
    folders: async () =>
      expect(
        await call(config, "GET", "/proton-drive/folders"),
        [200],
        validateGateProtonDriveFolders,
        "GateProtonDriveFolders"
      ),
    list: async (folder) =>
      expect(
        await call(config, "POST", "/proton-drive/list", { folder }),
        [200],
        validateGateProtonDriveListing,
        "GateProtonDriveListing"
      ),
    read: async (folder, file) =>
      expect(
        await call(config, "POST", "/proton-drive/read", { folder, file }),
        [200],
        validateGateProtonDriveContent,
        "GateProtonDriveContent"
      ),
  }
}

/** Read-only access to Apple data over the gate socket. Writes are normal signed intents. */
export interface AppleClient {
  listCalendars(): Promise<GateAppleCalendarList>
  listReminderLists(): Promise<GateAppleCalendarList>
  listEvents(args: {
    calendarId: string
    start: string
    end: string
  }): Promise<GateAppleEventList>
  listReminders(args: {
    listId: string
    completedSince: string
  }): Promise<GateAppleReminderList>
}

/**
 * The default call limit is above the gate's EventKit bridge wait (APPLE_BRIDGE_TIMEOUT_MS, 55 s),
 * so a read the gate is still waiting on is not reported failed (#914).
 */
export function createAppleClient(options: IntentClientOptions): AppleClient {
  const config = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? 60_000,
  }
  return {
    listCalendars: async () =>
      expect(
        await call(config, "GET", "/apple/calendars"),
        [200],
        validateGateAppleCalendarList,
        "GateAppleCalendarList"
      ),
    listReminderLists: async () =>
      expect(
        await call(config, "GET", "/apple/reminder-lists"),
        [200],
        validateGateAppleCalendarList,
        "GateAppleCalendarList"
      ),
    listEvents: async (args) =>
      expect(
        await call(
          config,
          "GET",
          `/apple/events?${new URLSearchParams(args).toString()}`
        ),
        [200],
        validateGateAppleEventList,
        "GateAppleEventList"
      ),
    listReminders: async (args) =>
      expect(
        await call(
          config,
          "GET",
          `/apple/reminders?${new URLSearchParams(args).toString()}`
        ),
        [200],
        validateGateAppleReminderList,
        "GateAppleReminderList"
      ),
  }
}
