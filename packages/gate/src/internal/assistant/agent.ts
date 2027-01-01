import type { AssistantSetting } from "@eido/schemas"
import type { Log } from "../http"
import type { AssistantLinkState, AssistantStatus } from "../health/seen"
import {
  INTERNAL_ERROR,
  TOOLS_LIST_CHANGED,
  UNFINISHED_CALL,
  type JsonRpcResponse,
} from "./mcp"

// The gate's one outbound link to the remote assistant relay (#1186, ADR 0018). The relay runs
// in its own container on this Mac and publishes its agent port on loopback only; the gate
// long-polls it for the MCP messages a remote client sent and posts each answer back as soon as
// it is ready, so a slow call holds up no other. The gate opens no listener for this, and the
// relay never reaches the gate: it can only queue messages for the gate to answer. The agent
// token stays in the gate's vault and only ever goes to the loopback address
// `parseAssistantSetting` allows.
//
// An answer the relay did not take for a reason that may pass is posted again, as the relay's
// own client does. Only the post is repeated, never the call: the relay takes the first answer to
// a call and ignores any other, so one that arrived although its post failed does no harm.
//
// Each time it connects, after the gate starts or after the relay was out of reach, and whenever
// the tools on offer change (the owner's access rules changed, ADR 0023), it tells the relay
// its tool list may have changed (`notifications/tools/list_changed`), so a gateway in front of
// several agents, and the clients behind it, list eido's tools again. A change is seen at the
// next poll, so within POLL_WAIT_SECONDS.

export const POLL_WAIT_SECONDS = 25
const POLL_TIMEOUT_MS = (POLL_WAIT_SECONDS + 10) * 1000
const DELIVER_TIMEOUT_MS = 10_000
/** Posts of one answer in all, and the wait before the second, which doubles after that. */
const DELIVER_TRIES = 3
const DELIVER_RETRY_MS = 250
/** The relay answers a call itself after this long, and ignores the answer that comes later. */
const RELAY_CALL_MS = 60_000
/** Under the gateway's 10 s grace, so eido's tools stay listed across a relay restart. */
const MAX_BACKOFF_MS = 5_000
/** How long to wait before looking for a token again when none is stored yet. */
export const NO_TOKEN_RETRY_MS = 60_000

export type AssistantAgentOptions = {
  setting: Pick<AssistantSetting, "host" | "port">
  /** The agent token from the gate's vault, or undefined before `assistant-link` has run. */
  token: () => Promise<string | undefined>
  handle: (message: unknown) => Promise<JsonRpcResponse | undefined>
  /** When the assistant last asked, from before this start. */
  lastCallAt?: number | undefined
  /** Changes when the tools on offer change (mcp.ts `fingerprint`). */
  toolsFingerprint?: () => string
  /** Told when the relay answers again, and when it no longer does. */
  onLink?: (up: boolean) => void
  log: Log
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export type AssistantAgent = {
  stop: () => Promise<void>
  status: () => AssistantStatus
}

function relayBase(setting: AssistantAgentOptions["setting"]): string {
  const host = setting.host === "::1" ? "[::1]" : setting.host
  return `http://${host}:${String(setting.port)}`
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done)
  })
}

/** A short, content-free reason for the log: an error code or class, never a body. */
function reason(error: unknown): string {
  if (error instanceof Error) {
    const cause: unknown = error.cause
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      typeof cause.code === "string"
    )
      return cause.code.slice(0, 64)
    return error.name
  }
  return "unknown"
}

function withTimeout(signal: AbortSignal, ms: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)])
}

type Told = { announced: boolean; sending: boolean; tools: string }

/** Why the relay did not take a post: `mayPass` when the same post could still go through. */
type NotTaken = { mayPass: boolean; fields: Record<string, string> }

const untold = (): Told => ({ announced: false, sending: false, tools: "" })

/** The id to answer a failed request under; notifications and junk have none. */
function requestId(message: unknown): string | number | undefined {
  if (typeof message !== "object" || message === null || !("id" in message))
    return undefined
  const { id } = message
  return typeof id === "string" || typeof id === "number" ? id : undefined
}

/** Starts the poll loop; `stop` aborts it and waits for it to end. */
export function startAssistantAgent(
  options: AssistantAgentOptions
): AssistantAgent {
  const fetchImpl = options.fetch ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const base = relayBase(options.setting)
  const abort = new AbortController()
  const now = options.now ?? Date.now
  let lastState: AssistantLinkState = "starting"
  let lastCallAt = options.lastCallAt
  const note = (
    state: AssistantLinkState,
    fields: Record<string, string> = {}
  ) => {
    if (state === lastState) return
    lastState = state
    options.log(`assistant.${state}`, fields)
  }

  let linked: boolean | undefined
  const link = (up: boolean) => {
    if (up === linked) return
    linked = up
    options.onLink?.(up)
  }

  /** Posts once; undefined when the relay took it. */
  const post = async (
    token: string,
    body: string
  ): Promise<NotTaken | undefined> => {
    try {
      const { ok, status } = await fetchImpl(`${base}/agent/deliver`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body,
        // A redirect would carry the token and what the owner's rules gave out to another address.
        redirect: "error",
        signal: withTimeout(abort.signal, DELIVER_TIMEOUT_MS),
      })
      return ok
        ? undefined
        : {
            mayPass: status === 429 || status >= 500,
            fields: { status: String(status) },
          }
    } catch (error) {
      return { mayPass: true, fields: { reason: reason(error) } }
    }
  }

  /** The reply for one message; a handler that throws answers that id alone with an error. */
  const replyTo = async (
    message: unknown
  ): Promise<JsonRpcResponse | undefined> => {
    try {
      return await options.handle(message)
    } catch (error) {
      options.log("assistant.answer_failed", { reason: reason(error) })
      const id = requestId(message)
      return id === undefined
        ? undefined
        : {
            jsonrpc: "2.0",
            id,
            error: {
              code: INTERNAL_ERROR,
              message: UNFINISHED_CALL,
            },
          }
    }
  }

  /** Runs a message once and posts its answer, again if need be until the relay stops waiting. */
  const answer = async (token: string, message: unknown, until: number) => {
    const reply = await replyTo(message)
    if (reply === undefined) return
    const body = JSON.stringify([reply])
    let wait = DELIVER_RETRY_MS
    for (let tries = 1; !abort.signal.aborted; tries += 1) {
      const notTaken = await post(token, body)
      if (notTaken === undefined || abort.signal.aborted) return
      if (
        !notTaken.mayPass ||
        tries === DELIVER_TRIES ||
        Date.now() + wait >= until
      ) {
        options.log("assistant.deliver_failed", notTaken.fields)
        return
      }
      await sleep(wait, abort.signal)
      wait *= 2
    }
  }

  /** Tells the relay the list changed; only a delivery it accepts counts, else the next poll retries. */
  const announce = async (
    token: string,
    told: Told,
    tools: string | undefined
  ) => {
    told.sending = true
    const notTaken = await post(token, JSON.stringify([TOOLS_LIST_CHANGED]))
    told.sending = false
    if (notTaken !== undefined) {
      options.log("assistant.announce_failed", notTaken.fields)
      return
    }
    told.announced = true
    if (tools !== undefined) told.tools = tools
  }

  const loop = async () => {
    let backoff = 0
    // What the relay has been told about the tool list since this connection began. A new
    // object per connection, so a delivery still in flight from the old one changes nothing.
    let told = untold()
    while (!abort.signal.aborted) {
      let token: string | undefined
      try {
        token = await options.token()
      } catch (error) {
        note("token_unreadable", { reason: reason(error) })
        await sleep(NO_TOKEN_RETRY_MS, abort.signal)
        continue
      }
      if (token === undefined) {
        told = untold()
        note("no_token")
        await sleep(NO_TOKEN_RETRY_MS, abort.signal)
        continue
      }
      try {
        const response = await fetchImpl(
          `${base}/agent/poll?wait=${String(POLL_WAIT_SECONDS)}`,
          {
            headers: { authorization: `Bearer ${token}` },
            redirect: "error",
            signal: withTimeout(abort.signal, POLL_TIMEOUT_MS),
          }
        )
        if (response.status === 401) {
          told = untold()
          note("token_refused")
          await sleep(NO_TOKEN_RETRY_MS, abort.signal)
          continue
        }
        if (response.status !== 200 && response.status !== 204) {
          throw new Error(`poll answered ${String(response.status)}`)
        }
        note("connected")
        link(true)
        backoff = 0
        const tools = fingerprint()
        if (
          !told.sending &&
          (!told.announced || (tools !== undefined && tools !== told.tools))
        ) {
          void announce(token, told, tools)
        }
        if (response.status === 204) continue
        const body: unknown = await response.json()
        if (!Array.isArray(body)) throw new Error("poll body is not a list")
        const until = Date.now() + RELAY_CALL_MS
        // Answer in the background so the next poll is not held up by a slow read.
        for (const message of body) {
          lastCallAt = now()
          void answer(token, message, until).catch((error: unknown) => {
            options.log("assistant.answer_failed", { reason: reason(error) })
          })
        }
      } catch (error) {
        if (abort.signal.aborted) break
        told = untold()
        note("relay_unreachable", { reason: reason(error) })
        link(false)
        backoff = Math.min(MAX_BACKOFF_MS, backoff === 0 ? 1000 : backoff * 2)
        await sleep(backoff, abort.signal)
      }
    }
  }

  // Undefined when the list cannot be read now: the server refuses calls then, and the last
  // announcement stands until the list reads again.
  const fingerprint = (): string | undefined => {
    try {
      return options.toolsFingerprint?.() ?? ""
    } catch {
      return undefined
    }
  }

  const running = loop()
  return {
    stop: async () => {
      abort.abort()
      await running
    },
    status: () => ({
      state: lastState,
      ...(lastCallAt === undefined ? {} : { lastCallAt }),
    }),
  }
}
