import { request as httpRequest } from "node:http"
import {
  validateStackError,
  validateStackJobStatus,
  validateStackLoginItem,
  validateStackModelList,
  validateStackSettings,
  validateStackUpdate,
  validateStackSetup,
  type SetupRecordRequest,
  type SetupRepairRequest,
  type SetupSettingsRequest,
  type StackError,
  type StackJobRequest,
  type StackJobStatus,
  type StackLoginItem,
  type StackModelList,
  type StackSettings,
  type StackSettingsWrite,
  type StackUpdate,
  type StackUpdateStart,
  type StackSetup,
  type ValidationResult,
} from "@eido/schemas"

// The gate's client for the stack supervisor (#644, ADR 0009 Decision 6): HTTP over the owner-only
// Unix socket `<stackDir>/run/supervisor/supervisor.sock`. Every reply, refusals included, is checked by its
// schema in @eido/schemas; a reply that fails it is an error, never data. The client does nothing
// else: no retries, no caching, no secrets.

/** The supervisor could not be reached, or did not answer within the timeout. */
export class SupervisorUnavailableError extends Error {
  override name = "SupervisorUnavailableError"
  /** It was reached and only its answer is missing, so what was asked may have been done. */
  readonly asked: boolean
  constructor(message: string, asked = false) {
    super(message)
    this.asked = asked
  }
}

/** The supervisor refused the request, or its reply failed the schema (`bad_response`). */
export class SupervisorRequestError extends Error {
  override name = "SupervisorRequestError"
  readonly status: number
  readonly code: StackError["error"] | "bad_response"
  constructor(
    status: number,
    code: StackError["error"] | "bad_response",
    message: string
  ) {
    super(message)
    this.status = status
    this.code = code
  }
}

export type SupervisorClientOptions = {
  socketPath: string
  /** Per-call limit; default 2 s. */
  timeoutMs?: number
}

export type SupervisorClient = {
  jobs: () => Promise<StackJobStatus>
  /** Each resolves on 202 with the status as the operation begins; GET /jobs reports its end. */
  start: (names: StackJobRequest["names"]) => Promise<StackJobStatus>
  stop: (names: StackJobRequest["names"]) => Promise<StackJobStatus>
  restart: (names: StackJobRequest["names"]) => Promise<StackJobStatus>
  models: () => Promise<StackModelList>
  useModel: (id: string) => Promise<StackModelList>
  /** Resolves on 202 with the status that lists the new download task. */
  fetchModel: (id: string) => Promise<StackJobStatus>
  settings: () => Promise<StackSettings>
  /** Whether the stack starts at login (#664); refused with `unsupported` off macOS. */
  loginItem: () => Promise<StackLoginItem>
  setLoginItem: (enabled: boolean) => Promise<StackLoginItem>
  writeSettings: (write: StackSettingsWrite) => Promise<StackSettings>
  /** The version that runs, an offered update, the one that runs now and how the last ended. */
  update: () => Promise<StackUpdate>
  /** Resolves on 202 while the supervisor asks GitHub; `update` has the answer. */
  lookForUpdate: () => Promise<StackUpdate>
  /** The owner asks for the version eido went back from: it is offered once more. */
  offerUpdateAgain: () => Promise<StackUpdate>
  /** The owner has seen how the last update ended. */
  updateSeen: () => Promise<StackUpdate>
  /** Resolves on 202 once the supervisor has checked the owner's signature itself and begun. */
  startUpdate: (start: StackUpdateStart) => Promise<StackUpdate>
  /** What the Mac knows by itself, for the guided setup and the doctor (ADR 0025). */
  setup: () => Promise<StackSetup>
  recordSetup: (record: SetupRecordRequest) => Promise<StackSetup>
  /** Resolves on 202: what reads the settings is started again afterwards. */
  changeSettings: (settings: SetupSettingsRequest) => Promise<StackSetup>
  /** Resolves on 202 as the repair begins. */
  repair: (repair: SetupRepairRequest) => Promise<StackSetup>
}

type Answer = { status: number; body: unknown }

const DEFAULT_TIMEOUT_MS = 2000
/** Before it starts an update the supervisor asks GitHub once more, for up to 10 s a question. */
const START_UPDATE_TIMEOUT_MS = 45_000
/** The supervisor looks at several things on the Mac before it answers these. */
const SETUP_TIMEOUT_MS = 10_000

function call(
  options: Required<SupervisorClientOptions>,
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<Answer> {
  const text = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    let asked = false
    const unavailable = () =>
      reject(
        new SupervisorUnavailableError(
          "the stack supervisor is not reachable",
          asked
        )
      )
    const request = httpRequest(
      {
        socketPath: options.socketPath,
        path,
        method,
        signal: AbortSignal.timeout(options.timeoutMs),
        headers:
          text === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(text),
              },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("error", unavailable)
        response.on("end", () => {
          let parsed: unknown
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          } catch {
            parsed = undefined
          }
          resolve({ status: response.statusCode ?? 0, body: parsed })
        })
      }
    )
    request.on("error", unavailable)
    request.on("socket", (socket) => {
      // One that is used again is connected already.
      asked = !socket.connecting
      socket.once("connect", () => {
        asked = true
      })
    })
    request.end(text)
  })
}

function check<T>(
  answer: Answer,
  status: number,
  validate: (value: unknown) => ValidationResult<T>,
  what: string
): T {
  if (answer.status !== status) {
    const refusal = validateStackError(answer.body)
    throw refusal.ok
      ? new SupervisorRequestError(
          answer.status,
          refusal.value.error,
          refusal.value.message
        )
      : new SupervisorRequestError(
          answer.status,
          "bad_response",
          "the supervisor's refusal is not a StackError"
        )
  }
  const result = validate(answer.body)
  if (!result.ok)
    throw new SupervisorRequestError(
      answer.status,
      "bad_response",
      `the supervisor's response is not a ${what}`
    )
  return result.value
}

/** A client for the stack supervisor's socket at `socketPath`. */
export function createSupervisorClient(
  options: SupervisorClientOptions
): SupervisorClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
  const setup = async (
    method: "GET" | "POST",
    path: string,
    status: number,
    body?: unknown
  ) =>
    check(
      await call(
        { ...resolved, timeoutMs: options.timeoutMs ?? SETUP_TIMEOUT_MS },
        method,
        path,
        body
      ),
      status,
      validateStackSetup,
      "StackSetup"
    )
  const jobs = async (
    verb: "start" | "stop" | "restart",
    names: StackJobRequest["names"]
  ) =>
    check(
      await call(resolved, "POST", `/jobs/${verb}`, { names }),
      202,
      validateStackJobStatus,
      "StackJobStatus"
    )
  return {
    jobs: async () =>
      check(
        await call(resolved, "GET", "/jobs"),
        200,
        validateStackJobStatus,
        "StackJobStatus"
      ),
    start: (names) => jobs("start", names),
    stop: (names) => jobs("stop", names),
    restart: (names) => jobs("restart", names),
    models: async () =>
      check(
        await call(resolved, "GET", "/models"),
        200,
        validateStackModelList,
        "StackModelList"
      ),
    useModel: async (id) =>
      check(
        await call(resolved, "POST", "/models/use", { id }),
        200,
        validateStackModelList,
        "StackModelList"
      ),
    fetchModel: async (id) =>
      check(
        await call(resolved, "POST", "/models/fetch", { id }),
        202,
        validateStackJobStatus,
        "StackJobStatus"
      ),
    settings: async () =>
      check(
        await call(resolved, "GET", "/settings"),
        200,
        validateStackSettings,
        "StackSettings"
      ),
    loginItem: async () =>
      check(
        await call(resolved, "GET", "/login-item"),
        200,
        validateStackLoginItem,
        "StackLoginItem"
      ),
    setLoginItem: async (enabled) =>
      check(
        await call(resolved, "POST", "/login-item", { enabled }),
        200,
        validateStackLoginItem,
        "StackLoginItem"
      ),
    writeSettings: async (write) =>
      check(
        await call(resolved, "POST", "/settings", write),
        200,
        validateStackSettings,
        "StackSettings"
      ),
    update: async () =>
      check(
        await call(resolved, "GET", "/update"),
        200,
        validateStackUpdate,
        "StackUpdate"
      ),
    lookForUpdate: async () =>
      check(
        await call(resolved, "POST", "/update/look", {}),
        202,
        validateStackUpdate,
        "StackUpdate"
      ),
    offerUpdateAgain: async () =>
      check(
        await call(resolved, "POST", "/update/again", {}),
        200,
        validateStackUpdate,
        "StackUpdate"
      ),
    updateSeen: async () =>
      check(
        await call(resolved, "POST", "/update/seen", {}),
        200,
        validateStackUpdate,
        "StackUpdate"
      ),
    startUpdate: async (start) =>
      check(
        await call(
          { ...resolved, timeoutMs: START_UPDATE_TIMEOUT_MS },
          "POST",
          "/update/start",
          start
        ),
        202,
        validateStackUpdate,
        "StackUpdate"
      ),
    setup: () => setup("GET", "/setup", 200),
    recordSetup: (record) => setup("POST", "/setup/records", 200, record),
    changeSettings: (settings) =>
      setup("POST", "/setup/settings", 202, settings),
    repair: (repair) => setup("POST", "/setup/repairs", 202, repair),
  }
}
