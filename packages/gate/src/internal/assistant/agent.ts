import type { AssistantSetting } from "@eido/schemas"
import type { Log } from "../http"
import { TOOLS_LIST_CHANGED, type JsonRpcResponse } from "./mcp"

// The gate's one outbound link to the remote assistant relay (#1186, ADR 0018). The relay runs
// in its own container on this Mac and publishes its agent port on loopback only; the gate
// long-polls it for the MCP messages a remote client sent and posts its answers back. The gate
// opens no listener for this, and the relay never reaches the gate: it can only queue messages
// for the gate to answer. The agent token stays in the gate's vault and only ever goes to the
// loopback address `parseAssistantSetting` allows.
//
// Each time it connects, after the gate starts or after the relay was out of reach, and whenever
// the tools on offer change (the owner signed a new access table, ADR 0019), it tells the relay
// its tool list may have changed (`notifications/tools/list_changed`), so a gateway in front of
// several agents, and the clients behind it, list eido's tools again. A change is seen at the
// next poll, so within POLL_WAIT_SECONDS.

export const POLL_WAIT_SECONDS = 25
const POLL_TIMEOUT_MS = (POLL_WAIT_SECONDS + 10) * 1000
const DELIVER_TIMEOUT_MS = 10_000
const MAX_BACKOFF_MS = 60_000
/** How long to wait before looking for a token again when none is stored yet. */
export const NO_TOKEN_RETRY_MS = 60_000

export type AssistantAgentOptions = {
  setting: Pick<AssistantSetting, "host" | "port">
  /** The agent token from the gate's vault, or undefined before `assistant-link` has run. */
  token: () => Promise<string | undefined>
  handle: (message: unknown) => Promise<JsonRpcResponse | undefined>
  /** Changes when the tools on offer change (mcp.ts `fingerprint`). */
  toolsFingerprint?: () => string
  log: Log
  fetch?: typeof fetch
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export type AssistantAgent = { stop: () => Promise<void> }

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
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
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

/** Starts the poll loop; `stop` aborts it and waits for it to end. */
export function startAssistantAgent(
  options: AssistantAgentOptions
): AssistantAgent {
  const fetchImpl = options.fetch ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const base = relayBase(options.setting)
  const abort = new AbortController()
  let lastState = ""
  const note = (state: string, fields: Record<string, string> = {}) => {
    if (state === lastState) return
    lastState = state
    options.log(`assistant.${state}`, fields)
  }

  const deliver = async (
    token: string,
    replies: ReadonlyArray<JsonRpcResponse | typeof TOOLS_LIST_CHANGED>
  ) => {
    const response = await fetchImpl(`${base}/agent/deliver`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(replies),
      signal: withTimeout(abort.signal, DELIVER_TIMEOUT_MS),
    })
    if (!response.ok)
      options.log("assistant.deliver_failed", {
        status: String(response.status),
      })
  }

  const answer = async (token: string, messages: unknown[]) => {
    const replies = await Promise.all(
      messages.map((message) => options.handle(message))
    )
    const ready = replies.filter(
      (reply): reply is JsonRpcResponse => reply !== undefined
    )
    if (ready.length > 0) await deliver(token, ready)
  }

  const loop = async () => {
    let backoff = 0
    // Whether the relay has been told about the tool list since this connection began, and
    // which tool list it was told about.
    let announced = false
    let announcedTools = ""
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
        announced = false
        note("no_token")
        await sleep(NO_TOKEN_RETRY_MS, abort.signal)
        continue
      }
      try {
        const response = await fetchImpl(
          `${base}/agent/poll?wait=${String(POLL_WAIT_SECONDS)}`,
          {
            headers: { authorization: `Bearer ${token}` },
            signal: withTimeout(abort.signal, POLL_TIMEOUT_MS),
          }
        )
        if (response.status === 401) {
          announced = false
          note("token_refused")
          await sleep(NO_TOKEN_RETRY_MS, abort.signal)
          continue
        }
        if (response.status !== 200 && response.status !== 204) {
          throw new Error(`poll answered ${String(response.status)}`)
        }
        note("connected")
        backoff = 0
        const tools = fingerprint()
        if (!announced || (tools !== undefined && tools !== announcedTools)) {
          announced = true
          if (tools !== undefined) announcedTools = tools
          void deliver(token, [TOOLS_LIST_CHANGED]).catch((error: unknown) => {
            options.log("assistant.announce_failed", { reason: reason(error) })
          })
        }
        if (response.status === 204) continue
        const body: unknown = await response.json()
        if (!Array.isArray(body)) throw new Error("poll body is not a list")
        // Answer in the background so the next poll is not held up by a slow read.
        void answer(token, body).catch((error: unknown) => {
          options.log("assistant.answer_failed", { reason: reason(error) })
        })
      } catch (error) {
        if (abort.signal.aborted) break
        announced = false
        note("relay_unreachable", { reason: reason(error) })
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
  }
}
