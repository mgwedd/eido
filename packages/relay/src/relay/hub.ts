/**
 * AgentHub: the relay's switchboard between Claude's HTTP requests and the
 * single outbound connection from the Mac.
 *
 * The Mac long-polls for queued messages and posts responses back. The hub
 * rewrites every forwarded request id to one of its own, so requests from two
 * Claude sessions that both use id 1 never collide, and maps the response back
 * to the caller's original id. The relay's ids carry a random per-process
 * prefix, so an answer to a request from before a restart matches nothing.
 *
 * The hub holds messages only in memory and only until they are delivered or
 * time out. It never logs message contents.
 *
 * A request waits a limited time for a poll to pick it up. That also holds in
 * the seconds after a poll ends, while the Mac still counts as connected: it
 * may be about to poll again, or it may just have left. How long depends on how
 * long it has been gone while the relay was awake to notice, which the hub
 * counts in tick() calls rather than by the clock: a Mac that slept for hours
 * has been missing for no ticks when it wakes, so a call made then still gets
 * the full wait.
 */

import { randomBytes } from "node:crypto"

import { DEFAULT_SERVICE_NAME } from "./config.js"
import type {
  JSONRPCMessage,
  JSONRPCNotification,
  RequestId,
} from "@modelcontextprotocol/sdk/types.js"
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
} from "@modelcontextprotocol/sdk/types.js"

export const AGENT_OFFLINE = -32000
export const AGENT_TIMEOUT = -32001
export const RELAY_BUSY = -32002
/** Sent by the reference agent when its answer is over the relay's body limit. */
export const REPLY_TOO_LARGE = -32003
/** JSON-RPC code LSP and others use for a cancelled request; the caller ignores it. */
const REQUEST_CANCELLED = -32800
/** How long a request waits for the agent to pick it up before failing. */
export const CONNECT_WAIT_MS = 15_000
/** The same, once the agent has been gone for AWAY_TICKS: it is not just restarting. */
export const AWAY_WAIT_MS = 2_000
/** How often whoever owns a hub calls tick(). */
export const TICK_MS = 2_000
/** Ticks without the agent, about a minute, after which it counts as away. */
export const AWAY_TICKS = 30

const MAY_HAVE_HAPPENED =
  "the action may still have happened. Check before retrying."

export interface AgentHubOptions {
  /** How long a forwarded request may wait for the Mac's answer. */
  requestTimeoutMs: number
  /** Most messages that may wait for the Mac at once. */
  queueLimit?: number
  /**
   * How long after a poll ends the Mac still counts as connected, to cover the
   * moment between one long-poll finishing and the next arriving.
   */
  onlineGraceMs?: number
  /**
   * How long a request that no poll has picked up waits for one, which covers
   * a relay restart or a Mac waking. Counts toward requestTimeoutMs.
   */
  connectWaitMs?: number
  /** The wait once the Mac has been gone for awayTicks; never longer than connectWaitMs. */
  awayWaitMs?: number
  /** Ticks without the Mac after which it counts as away. */
  awayTicks?: number
  /** Most messages handed to one poll. */
  batchLimit?: number
  /** What the agent is called in error messages; default "MCP server". */
  serviceName?: string
  /** What the owner runs on the Mac to start the agent, for error messages. */
  startCommand?: string
  /** Whether the relay runs on the agent's own Mac, so that its being up means the Mac is awake. */
  onMac?: boolean
  /** Called when a poll arrives while the agent counted as disconnected. */
  onOnline?: () => void
  /**
   * Called with each notification the agent delivers. Without it they are
   * dropped, as a plain relay has no session to send them on.
   */
  onNotification?: (message: JSONRPCNotification) => void
  now?: () => number
}

interface PendingRequest {
  originalId: RequestId
  /** Who asked, so only they can cancel it. */
  caller: string
  /** Runs while the request is in the queue; unset once a poll has taken it. */
  connectTimer: NodeJS.Timeout | undefined
  resolve: (message: JSONRPCMessage) => void
  timer: NodeJS.Timeout
}

interface Waiter {
  resolve: (messages: JSONRPCMessage[]) => void
  timer: NodeJS.Timeout
}

/** "40 seconds", "5 minutes", "3 hours", "2 days": the largest unit that fits, rounded down. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const [n, unit] =
    seconds < 60
      ? [seconds, "second"]
      : seconds < 3600
        ? [Math.floor(seconds / 60), "minute"]
        : seconds < 86_400
          ? [Math.floor(seconds / 3600), "hour"]
          : [Math.floor(seconds / 86_400), "day"]
  return `${n} ${unit}${n === 1 ? "" : "s"}`
}

export function errorResponse(
  id: RequestId,
  code: number,
  message: string
): JSONRPCMessage {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

export class AgentHub {
  private readonly queue: JSONRPCMessage[] = []
  private readonly pending = new Map<string, PendingRequest>()
  private waiter: Waiter | undefined
  private lastSeen = Number.NEGATIVE_INFINITY
  private readonly startedAt: number
  /** tick() calls since the Mac was last connected. */
  private missedTicks = 0
  private counter = 0
  private readonly idPrefix = `r${randomBytes(6).toString("hex")}-`
  private closed = false

  private readonly requestTimeoutMs: number
  private readonly queueLimit: number
  private readonly onlineGraceMs: number
  private readonly connectWaitMs: number
  private readonly awayWaitMs: number
  private readonly awayTicks: number
  private readonly batchLimit: number
  private readonly now: () => number
  private readonly serviceName: string
  private readonly startCommand: string | undefined
  private readonly onMac: boolean
  private readonly onOnline: (() => void) | undefined
  private readonly onNotification:
    ((message: JSONRPCNotification) => void) | undefined

  constructor(opts: AgentHubOptions) {
    this.requestTimeoutMs = opts.requestTimeoutMs
    this.queueLimit = opts.queueLimit ?? 100
    this.onlineGraceMs = opts.onlineGraceMs ?? 10_000
    this.connectWaitMs = opts.connectWaitMs ?? CONNECT_WAIT_MS
    this.awayWaitMs = Math.min(
      opts.awayWaitMs ?? AWAY_WAIT_MS,
      this.connectWaitMs
    )
    this.awayTicks = opts.awayTicks ?? AWAY_TICKS
    this.batchLimit = opts.batchLimit ?? 50
    this.now = opts.now ?? Date.now
    this.startedAt = this.now()
    this.serviceName = opts.serviceName ?? DEFAULT_SERVICE_NAME
    this.startCommand = opts.startCommand
    this.onMac = opts.onMac ?? false
    this.onOnline = opts.onOnline
    this.onNotification = opts.onNotification
  }

  /** The Mac counts as connected while a poll is open or shortly after one. */
  isOnline(): boolean {
    return (
      this.waiter !== undefined ||
      this.now() - this.lastSeen < this.onlineGraceMs
    )
  }

  /** Called every TICK_MS by the hub's owner, while the relay is awake. */
  tick(): void {
    this.missedTicks = this.isOnline() ? 0 : this.missedTicks + 1
  }

  /** Gone for about a minute of the relay's own waking time, so probably not just restarting. */
  private isAway(): boolean {
    return this.missedTicks >= this.awayTicks
  }

  /** How long the Mac has been silent, finishing "it is not connected: ...". */
  lastHeard(): string {
    return this.lastSeen === Number.NEGATIVE_INFINITY
      ? `it has not connected since the relay started ${duration(this.now() - this.startedAt)} ago`
      : `the relay last heard from it ${duration(this.now() - this.lastSeen)} ago`
  }

  /** What is known to be fine, and what to do about an absent Mac. */
  advice(): string {
    const start = this.startCommand
      ? `run this on the Mac: ${this.startCommand}`
      : `check that the ${this.serviceName} agent is running on the Mac.`
    if (!this.isAway())
      return `It may still be starting, so try again in a minute. If it stays away, ${start}`
    const known = this.onMac
      ? `The relay is up and the Mac is awake, so it is the ${this.serviceName} agent that is down.`
      : "The relay itself is up; the Mac may be asleep or offline, or the agent may have stopped."
    return `${known} To fix it, ${start}`
  }

  private notConnected(): string {
    return `${this.serviceName} is not connected: ${this.lastHeard()}. Nothing was done. ${this.advice()}`
  }

  /**
   * Forward one message from Claude. Requests resolve with the Mac's response
   * (or an error response); notifications resolve with undefined. Responses
   * from Claude are dropped: the Mac never sends requests through the relay.
   * `caller` names who sent it (a session or client), so a cancellation only
   * reaches a request of the same caller.
   */
  forward(
    message: JSONRPCMessage,
    caller = ""
  ): Promise<JSONRPCMessage | undefined> {
    if (isJSONRPCRequest(message)) {
      const id = message.id
      if (this.closed) {
        return Promise.resolve(
          errorResponse(
            id,
            AGENT_OFFLINE,
            "Relay is shutting down; nothing was done"
          )
        )
      }
      if (this.queue.length + this.pending.size >= this.queueLimit) {
        return Promise.resolve(
          errorResponse(id, RELAY_BUSY, "Relay is busy; try again shortly")
        )
      }
      const relayId = `${this.idPrefix}${++this.counter}`
      return new Promise((resolve) => {
        const timer = setTimeout(
          () => this.timedOut(relayId),
          this.requestTimeoutMs
        )
        const p: PendingRequest = {
          originalId: id,
          caller,
          resolve,
          timer,
          connectTimer: undefined,
        }
        this.pending.set(relayId, p)
        this.awaitPickup(relayId, p)
        this.enqueue({ ...message, id: relayId })
      })
    }
    if (isJSONRPCNotification(message)) {
      if (message.method === "notifications/cancelled")
        this.cancel(message, caller)
      else this.notify(message)
    }
    return Promise.resolve(undefined)
  }

  /**
   * A caller gave up on a request. It knows the request by its own id, the
   * Mac by the relay's. Nothing happens unless exactly one of the caller's
   * pending requests has that id: a wrong guess would cancel another's work.
   * Returns whether a request matched.
   */
  cancel(message: JSONRPCNotification, caller = ""): boolean {
    const requestId = message.params?.requestId
    const matches = [...this.pending].filter(
      ([, p]) => p.caller === caller && p.originalId === requestId
    )
    const match = matches.length === 1 ? matches[0] : undefined
    if (!match) return false
    const [relayId] = match
    // Still queued: taking it out is enough, the Mac never hears of it.
    if (!this.settle(relayId, REQUEST_CANCELLED, "Request cancelled")) {
      this.notify({
        ...message,
        params: { ...message.params, requestId: relayId },
      })
    }
    return true
  }

  /**
   * One long-poll from the Mac. Resolves at once with queued messages, or
   * waits up to `waitMs` for some. A newer poll replaces an older one.
   */
  poll(waitMs: number, signal?: AbortSignal): Promise<JSONRPCMessage[]> {
    this.seen()
    if (this.queue.length > 0 || this.closed)
      return Promise.resolve(this.drain())

    this.settleWaiter([])
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(
          () => this.settleWaiter([], waiter),
          Math.max(0, waitMs)
        ),
      }
      this.waiter = waiter
      // A dropped connection is not a sign of life, so it does not refresh lastSeen.
      signal?.addEventListener(
        "abort",
        () => this.settleWaiter([], waiter, false),
        { once: true }
      )
    })
  }

  /** Complete the open poll, if any (and only if it is `only`, when given). */
  private settleWaiter(
    messages: JSONRPCMessage[],
    only?: Waiter,
    alive = true
  ): void {
    const w = this.waiter
    if (!w || (only !== undefined && w !== only)) return
    this.waiter = undefined
    clearTimeout(w.timer)
    if (alive) this.lastSeen = this.now()
    w.resolve(messages)
  }

  /**
   * Responses from the Mac. Unknown ids (late, or never ours) are ignored.
   * Notifications go to onNotification when one is set; requests are dropped.
   */
  deliver(messages: readonly unknown[]): number {
    // A deliver is a sign of life too, so an agent whose first word after a
    // gap is a deliver still counts as coming online.
    this.seen()
    let matched = 0
    for (const m of messages) {
      if (!m || typeof m !== "object") continue
      const msg = m as JSONRPCMessage
      if (isJSONRPCNotification(msg)) {
        if (this.onNotification && !this.closed) this.onNotification(msg)
        continue
      }
      if (!isJSONRPCResultResponse(msg) && !isJSONRPCErrorResponse(msg))
        continue
      const relayId = String(msg.id)
      const p = this.pending.get(relayId)
      if (!p) continue
      this.pending.delete(relayId)
      this.clearTimers(p)
      p.resolve({ ...msg, id: p.originalId })
      matched++
    }
    return matched
  }

  /**
   * Put messages back at the front of the queue, for when a poll's connection
   * closed before they could be written to it.
   */
  requeue(messages: readonly JSONRPCMessage[]): void {
    // A request the relay has already answered must not run after all.
    const live = messages.filter(
      (m) => !isJSONRPCRequest(m) || this.pending.has(String(m.id))
    )
    if (this.closed || live.length === 0) return
    this.queue.unshift(...live)
    for (const m of live) {
      const relayId = isJSONRPCRequest(m) ? String(m.id) : ""
      const p = this.pending.get(relayId)
      if (p) this.awaitPickup(relayId, p)
    }
    if (this.waiter) this.settleWaiter(this.drain())
  }

  /** Fail everything outstanding; used on shutdown. */
  close(): void {
    this.closed = true
    for (const relayId of [...this.pending.keys()]) {
      const queued = this.queue.some(
        (m) => isJSONRPCRequest(m) && m.id === relayId
      )
      this.settle(
        relayId,
        AGENT_OFFLINE,
        queued
          ? "Relay is shutting down"
          : `Relay is shutting down; ${MAY_HAVE_HAPPENED}`
      )
    }
    this.queue.length = 0
    this.settleWaiter([])
  }

  /** The Mac has just shown a sign of life. */
  private seen(): void {
    const wasOnline = this.isOnline()
    this.lastSeen = this.now()
    this.missedTicks = 0
    // It is there, so what is still queued gets the full wait from now.
    for (const [relayId, p] of this.pending)
      if (p.connectTimer) this.awaitPickup(relayId, p)
    if (!wasOnline && !this.closed && this.onOnline)
      queueMicrotask(this.onOnline)
  }

  private notify(message: JSONRPCNotification): void {
    if (!this.closed && this.isOnline() && this.queue.length < this.queueLimit)
      this.enqueue(message)
  }

  /** Start, or start again, the wait of a queued request for a poll to take it. */
  private awaitPickup(relayId: string, p: PendingRequest): void {
    clearTimeout(p.connectTimer)
    // Never sooner than it stops counting as connected, however short the wait is set.
    const connectedFor = Math.min(
      this.lastSeen + this.onlineGraceMs - this.now(),
      this.requestTimeoutMs
    )
    const wait = Math.max(
      this.isAway() ? this.awayWaitMs : this.connectWaitMs,
      connectedFor
    )
    p.connectTimer = setTimeout(() => this.timedOut(relayId), wait)
  }

  private timedOut(relayId: string): void {
    const queued = this.pending.get(relayId)?.connectTimer !== undefined
    if (queued && !this.isOnline()) {
      this.settle(relayId, AGENT_OFFLINE, this.notConnected())
      return
    }
    this.settle(
      relayId,
      AGENT_TIMEOUT,
      queued
        ? `${this.serviceName} host did not pick up the request in time; nothing was done`
        : `${this.serviceName} host did not answer in time; ${MAY_HAVE_HAPPENED}`
    )
  }

  /** Answer a pending request with an error. True if it never left the queue. */
  private settle(relayId: string, code: number, message: string): boolean {
    const p = this.pending.get(relayId)
    if (!p) return false
    this.pending.delete(relayId)
    this.clearTimers(p)
    const queued = this.dropQueued(relayId)
    p.resolve(errorResponse(p.originalId, code, message))
    return queued
  }

  private clearTimers(p: PendingRequest): void {
    clearTimeout(p.timer)
    clearTimeout(p.connectTimer)
  }

  private enqueue(message: JSONRPCMessage): void {
    this.queue.push(message)
    if (this.waiter) this.settleWaiter(this.drain())
  }

  private drain(): JSONRPCMessage[] {
    const taken = this.queue.splice(0, this.batchLimit)
    for (const m of taken) {
      const p = isJSONRPCRequest(m) ? this.pending.get(String(m.id)) : undefined
      if (!p) continue
      clearTimeout(p.connectTimer)
      p.connectTimer = undefined
    }
    return taken
  }

  private dropQueued(relayId: string): boolean {
    const i = this.queue.findIndex(
      (m) => isJSONRPCRequest(m) && m.id === relayId
    )
    if (i >= 0) this.queue.splice(i, 1)
    return i >= 0
  }
}
