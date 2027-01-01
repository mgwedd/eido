/**
 * Gateway: one relay in front of several agents (upstreams).
 *
 * A plain relay is a pipe to one agent: every message from Claude goes to it
 * unchanged. A gateway instead answers MCP itself. It learns each upstream's
 * tools from the upstream, and shows Claude the merged list, each tool named
 * "<upstream>__<tool>". Its one tool of its own, relay__status, says which of
 * the upstreams the token covers are connected (D-023):
 *
 *   initialize     answered here: tools only, listChanged, what a Bad
 *                  Gateway means, and the instructions of the upstreams
 *                  the token covers. An upstream that connects later, or
 *                  changes them, has them added to an answer (D-025)
 *   ping           answered here
 *   tools/list     every connected upstream the token covers, asked live; one
 *                  that is away, slow or failing is shown as it last listed
 *   tools/call     routed by prefix to that upstream, prefix taken off;
 *                  relay__status is answered here
 *   notifications/cancelled
 *                  passed to the upstream running that request
 *   anything else  method not found (no resources, prompts or completions)
 *
 * Each upstream has its own agent token and its own AgentHub, so its own
 * queue, timeouts and connection state: one upstream being slow, full or gone
 * never affects another, and one cannot answer another's requests.
 *
 * Tools are found, never configured. When an upstream connects, the gateway
 * initializes it and lists its tools; when it sends
 * notifications/tools/list_changed the gateway lists again. A list is kept in
 * memory while its upstream is away (a restart or a sleeping Mac), and only
 * calls fail meanwhile. Whenever an upstream's tools change, listeners hear which
 * upstream, so the server can tell connected clients
 * (notifications/tools/list_changed).
 *
 * Like the hub, the gateway never logs message contents: only upstream names,
 * methods, tool names and counts.
 */

import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JSONRPCMessage,
  type JSONRPCNotification,
  type JSONRPCRequest,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js"

import { RELAY_PREFIX } from "./config.js"
import { AgentHub, CONNECT_WAIT_MS, errorResponse, TICK_MS } from "./hub.js"

export const TOOL_SEPARATOR = "__"
/** The gateway's own tool. No upstream may be named RELAY_PREFIX, so nothing else can have this name. */
export const STATUS_TOOL = `${RELAY_PREFIX}${TOOL_SEPARATOR}status`
/**
 * What a client should make of a failure the relay cannot explain itself,
 * because it was not there to answer. Sent at connect, while it is; it is the
 * same for every token and names no upstream.
 */
export function unreachableAdvice(onMac: boolean): string {
  const where = onMac
    ? "the owner's Mac is asleep or offline, or the relay on it is restarting. The relay comes back by itself, usually within a few minutes of the Mac being awake and online"
    : "the relay or its network is down"
  const lasting = onMac
    ? " If it lasts while the Mac is awake and online, the owner can run packages/relay/deploy/macos/relay-status.sh in their eido checkout on the Mac; its last line is the command that fixes it."
    : ""
  return (
    `If every tool here fails with Bad Gateway, a connection error or no answer, the relay itself was not reached: ${where}. ` +
    "A call you started while it was away did nothing. One already under way when it went may have been carried out, and the failure can look the same, " +
    "so read before you repeat a change; if the tool takes a request key, repeat it with the same key. " +
    "Do not keep retrying: tell the owner once, in plain words, what is waiting, and try again later." +
    `${lasting} An error that names an agent means that the relay is up; ${STATUS_TOOL} says which agents are connected.`
  )
}
/** Clients such as Claude accept tool names of 1 to 64 of these characters. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
/** Most pages of tools/list read from one upstream. */
const MAX_PAGES = 10
/** Most tools kept from one upstream. */
const MAX_TOOLS = 500
/** Longest instructions kept from one upstream. */
const MAX_INSTRUCTIONS = 4000
/** Longest a client's initialize or tools/list waits for one upstream. */
const LIST_WAIT_MS = 5000

export interface GatewayUpstream {
  name: string
  /** What errors call it. */
  label: string
  /** What the owner runs on the Mac to start its agent, for errors. */
  startCommand?: string
}

export interface GatewayOptions {
  upstreams: readonly GatewayUpstream[]
  /** How long a request to an upstream may wait for its answer. */
  requestTimeoutMs: number
  /** How long after a poll an upstream still counts as connected. */
  onlineGraceMs?: number
  /** How long a call waits for an absent upstream; see AgentHub. */
  connectWaitMs?: number
  /** Longest initialize or tools/list waits for one upstream; default 5 s. */
  listWaitMs?: number
  /** How often to notice upstreams that have dropped, and count how long they stay away; default 2 s. */
  checkIntervalMs?: number
  /** Whether the relay runs on the agents' own Mac; see AgentHub. */
  onMac?: boolean
  version?: string
  now?: () => number
  log?: (line: string) => void
}

/** A client session, as the gateway sees it. */
export interface Caller {
  /** Names the session, so it can cancel only its own calls. */
  id: string
  /** The instructions the session has been given, by upstream. */
  given: Map<string, string>
}

/** A tool as an upstream describes it; the gateway reads only its name. */
export type Tool = { name: string } & Record<string, unknown>

const STATUS_TOOL_ENTRY: Tool = {
  name: STATUS_TOOL,
  title: "Relay status",
  description:
    "Which of the agents behind this relay are connected, when each was last heard from, how many tools it offers, " +
    "and what the owner can run to bring back one that is away. Use it when a tool is missing or a call says its agent is not connected.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}

interface UpstreamState {
  name: string
  label: string
  hub: AgentHub
  online: boolean
  /** The upstream's tools under their prefixed names, or undefined until first listed. */
  tools: Tool[] | undefined
  /** Resolves when `tools` is first known. */
  listed: Promise<unknown>
  markListed: () => void
  instructions: string | undefined
  /** Whether the upstream has answered an initialize since the relay started, so `instructions` is its word. */
  met: boolean
  /** Resolves when the upstream has answered the initialize of its latest connection; mark is unset once it has. */
  introduced: Promise<unknown>
  markIntroduced: (() => void) | undefined
  /** A listing under way, so overlapping triggers share it, and the epoch it started in. True if it was kept. */
  listing: Promise<boolean> | undefined
  listingEpoch: number
  /** A second listing waiting for the one under way, so a burst of changes makes one more. */
  relist: Promise<boolean> | undefined
  /** The last word on it in the log is that a request failed, so its next listing is logged even if nothing changed. */
  failed: boolean
  /** Bumped whenever the upstream connects or drops, so a stale listing is discarded. */
  epoch: number
}

export class Gateway {
  private readonly upstreams = new Map<string, UpstreamState>()
  private readonly listeners = new Set<(upstream: string) => void>()
  private readonly timer: NodeJS.Timeout
  private readonly log: (line: string) => void
  private readonly version: string
  private readonly listWaitMs: number
  private readonly now: () => number
  private readonly onMac: boolean
  /** Until then, an upstream not yet listed may still be on its way back. */
  private readonly startupUntil: number
  private counter = 0
  private closed = false

  constructor(opts: GatewayOptions) {
    this.log = opts.log ?? (() => undefined)
    this.version = opts.version ?? "0.0.0"
    this.listWaitMs = opts.listWaitMs ?? LIST_WAIT_MS
    this.now = opts.now ?? Date.now
    this.onMac = opts.onMac ?? false
    this.startupUntil = this.now() + (opts.connectWaitMs ?? CONNECT_WAIT_MS)
    for (const u of opts.upstreams) {
      let markListed: () => void = () => undefined
      const listed = new Promise<void>((resolve) => (markListed = resolve))
      const state: UpstreamState = {
        name: u.name,
        label: u.label,
        hub: new AgentHub({
          requestTimeoutMs: opts.requestTimeoutMs,
          serviceName: u.label,
          onMac: this.onMac,
          ...(u.startCommand === undefined
            ? {}
            : { startCommand: u.startCommand }),
          ...(opts.onlineGraceMs === undefined
            ? {}
            : { onlineGraceMs: opts.onlineGraceMs }),
          ...(opts.connectWaitMs === undefined
            ? {}
            : { connectWaitMs: opts.connectWaitMs }),
          ...(opts.now ? { now: opts.now } : {}),
          onOnline: () => this.connected(state),
          onNotification: (n) => this.notified(state, n),
        }),
        online: false,
        tools: undefined,
        listed,
        markListed,
        instructions: undefined,
        met: false,
        introduced: Promise.resolve(),
        markIntroduced: undefined,
        listing: undefined,
        listingEpoch: 0,
        relist: undefined,
        failed: false,
        epoch: 0,
      }
      this.awaitIntroduction(state)
      this.upstreams.set(u.name, state)
    }
    this.timer = setInterval(
      () => this.check(),
      opts.checkIntervalMs ?? TICK_MS
    )
    this.timer.unref()
  }

  /** The hub an upstream's agent polls, or undefined for an unknown name. */
  hub(name: string): AgentHub | undefined {
    return this.upstreams.get(name)?.hub
  }

  names(): string[] {
    return [...this.upstreams.keys()]
  }

  /** Hear which upstream's tools changed (or which dropped). */
  onToolsChanged(listener: (upstream: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The tools a client covering `scopes` sees now, from what the gateway last learned. */
  currentTools(scopes: readonly string[]): Tool[] {
    return this.covered(scopes).flatMap((u) => u.tools ?? [])
  }

  /**
   * One message from a client whose token covers `scopes`. Requests resolve
   * with the response; notifications and responses resolve with undefined.
   */
  async handle(
    message: JSONRPCMessage,
    scopes: readonly string[],
    caller: Caller = { id: "", given: new Map() }
  ): Promise<JSONRPCMessage | undefined> {
    if (
      isJSONRPCNotification(message) &&
      message.method === "notifications/cancelled"
    ) {
      this.covered(scopes).some((u) => u.hub.cancel(message, caller.id))
    }
    if (!isJSONRPCRequest(message)) return undefined
    const { id } = message
    switch (message.method) {
      case "initialize":
        return this.initialize(message, scopes, caller)
      case "ping":
        return { jsonrpc: "2.0", id, result: {} }
      case "tools/list":
        return this.listTools(id, scopes)
      case "tools/call":
        return this.callTool(message, scopes, caller)
      default:
        return errorResponse(
          id,
          METHOD_NOT_FOUND,
          `Method not found: ${message.method.slice(0, 64)}`
        )
    }
  }

  close(): void {
    this.closed = true
    clearInterval(this.timer)
    for (const u of this.upstreams.values()) {
      u.hub.close()
      u.markListed()
      u.markIntroduced?.()
    }
    this.listeners.clear()
  }

  // ------------------------------------------------------------ requests ---

  private covered(scopes: readonly string[]): UpstreamState[] {
    return [...this.upstreams.values()].filter((u) => scopes.includes(u.name))
  }

  /** Just after the relay starts, when an upstream that is away may still be reconnecting. */
  private starting(): boolean {
    return this.now() < this.startupUntil
  }

  private async initialize(
    request: JSONRPCRequest,
    scopes: readonly string[],
    caller: Caller
  ): Promise<JSONRPCMessage> {
    const asked = request.params?.protocolVersion
    const protocolVersion =
      typeof asked === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(asked)
        ? asked
        : LATEST_PROTOCOL_VERSION
    // As tools/list does, wait a moment for upstreams still reconnecting, so
    // that a client does not get their tools without the instructions for them.
    const parts = await Promise.all(
      this.covered(scopes).map(async (u) => {
        if (u.hub.isOnline() || this.starting())
          await this.within(u.introduced, this.listWaitMs)
        if (u.met) return this.newInstructions(u, caller)
        return (
          `Tools named ${u.name}${TOOL_SEPARATOR}*: ${u.label} had not connected when this was written, so its instructions are missing here. ` +
          `Before you use one of these tools, call ${STATUS_TOOL}: once ${u.label} is connected, the answer gives them.`
        )
      })
    )
    return {
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "mcp-relay", version: this.version },
        instructions: [
          unreachableAdvice(this.onMac),
          ...parts.filter((p) => p !== undefined),
        ].join("\n\n"),
      },
    }
  }

  /** An upstream's instructions if the caller has not been given them as they are now, which this counts as doing. */
  private newInstructions(
    u: UpstreamState,
    caller: Caller
  ): string | undefined {
    if (!u.instructions || caller.given.get(u.name) === u.instructions)
      return undefined
    caller.given.set(u.name, u.instructions)
    return `Tools named ${u.name}${TOOL_SEPARATOR}*: ${u.instructions}`
  }

  /**
   * A tool's answer, ending with any instructions of `upstreams` that the
   * caller has not been given. They go last, so that a program that reads the
   * first part of an answer still finds what the tool put there.
   */
  private withInstructions(
    reply: JSONRPCMessage,
    upstreams: readonly UpstreamState[],
    caller: Caller
  ): JSONRPCMessage {
    if (!isJSONRPCResultResponse(reply) || !Array.isArray(reply.result.content))
      return reply
    const added = upstreams
      .map((u) => this.newInstructions(u, caller))
      .filter((p) => p !== undefined)
    if (added.length === 0) return reply
    const text = [
      "Added once by the relay: instructions you did not get when you connected, because the agent connected later or has changed them since.",
      ...added,
    ].join("\n\n")
    return {
      ...reply,
      result: {
        ...reply.result,
        content: [
          ...(reply.result.content as unknown[]),
          { type: "text", text },
        ],
      },
    }
  }

  private async listTools(
    id: RequestId,
    scopes: readonly string[]
  ): Promise<JSONRPCMessage> {
    // Ask each connected upstream now, so a restart that changed its tools
    // shows at once even if it never said so. One that is away or slow keeps
    // the list it gave last. Just after the relay starts there is no list to
    // keep, so wait a moment for upstreams still reconnecting.
    const starting = this.starting()
    const waits = this.covered(scopes).flatMap((u): Promise<unknown>[] => {
      if (u.hub.isOnline()) return [this.refresh(u)]
      return starting && u.tools === undefined ? [u.listed] : []
    })
    await Promise.all(waits.map((w) => this.within(w, this.listWaitMs)))
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: [...this.currentTools(scopes), STATUS_TOOL_ENTRY] },
    }
  }

  /** Wait for `work`, but no longer than `ms`, then undefined; the work carries on. */
  private async within<T>(
    work: Promise<T>,
    ms: number
  ): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<undefined>(
      (resolve) => (timer = setTimeout(() => resolve(undefined), ms))
    )
    const result = await Promise.race([work, late])
    clearTimeout(timer)
    return result
  }

  /** The gateway's own tool: how each upstream the token covers stands. Names, times and counts, then any instructions the caller has not had. */
  private status(
    id: RequestId,
    scopes: readonly string[],
    caller: Caller
  ): JSONRPCMessage {
    const covered = this.covered(scopes)
    const lines = covered.map((u) => {
      const count = u.tools?.length
      const tools =
        count === undefined
          ? "tools not listed yet"
          : `${count} tool${count === 1 ? "" : "s"}`
      if (u.hub.isOnline())
        return `${u.label} (${u.name}${TOOL_SEPARATOR}*): connected, ${tools}.`
      const kept =
        count === undefined
          ? ""
          : ` The tools it last offered (${count}) are still listed, but calls to them fail until it is back.`
      return `${u.label} (${u.name}${TOOL_SEPARATOR}*): not connected; ${u.hub.lastHeard()}.${kept} ${u.hub.advice()}`
    })
    return this.withInstructions(
      {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: lines.join("\n") }] },
      },
      covered,
      caller
    )
  }

  private async callTool(
    request: JSONRPCRequest,
    scopes: readonly string[],
    caller: Caller
  ): Promise<JSONRPCMessage> {
    const name = request.params?.name
    const cut = typeof name === "string" ? name.indexOf(TOOL_SEPARATOR) : -1
    const upstream =
      typeof name === "string" && cut > 0
        ? this.upstreams.get(name.slice(0, cut))
        : undefined
    const tool =
      typeof name === "string" && cut > 0
        ? name.slice(cut + TOOL_SEPARATOR.length)
        : ""
    if (name === STATUS_TOOL) return this.status(request.id, scopes, caller)
    // An upstream this token does not cover reads exactly like one that does not exist.
    if (!upstream || !scopes.includes(upstream.name) || tool === "") {
      const prefixes = this.covered(scopes).map(
        (u) => `${u.name}${TOOL_SEPARATOR}`
      )
      return errorResponse(
        request.id,
        INVALID_PARAMS,
        `Unknown tool: ${String(name).slice(0, 80)}. Nothing was done. This connection covers only tools whose names start with ` +
          `${[...prefixes, `${RELAY_PREFIX}${TOOL_SEPARATOR}`].join(" or ")}. If it belongs to another agent, reconnect and tick that agent on the sign-in page.`
      )
    }
    if (await this.gone(upstream, `${upstream.name}${TOOL_SEPARATOR}${tool}`)) {
      return errorResponse(
        request.id,
        INVALID_PARAMS,
        `Unknown tool: ${upstream.label} is connected but does not offer "${tool.slice(0, 64)}" now. It may have been turned off or ` +
          `renamed there since you last listed tools. Nothing was done. List the tools again to see what ${upstream.label} offers.`
      )
    }
    const reply = await upstream.hub.forward(
      { ...request, params: { ...request.params, name: tool } },
      caller.id
    )
    if (!reply) return errorResponse(request.id, INVALID_PARAMS, "No answer")
    // A call held for an absent upstream reaches it before the gateway's own
    // initialize does, so its answer can be here first.
    if (isJSONRPCResultResponse(reply))
      await this.within(upstream.introduced, this.listWaitMs)
    return this.withInstructions(reply, [upstream], caller)
  }

  /**
   * Whether a connected upstream has just said it does not offer a tool. The
   * list the gateway holds may be old, so ask again before saying so; if the
   * upstream does not answer that, the call goes to it and it decides.
   */
  private async gone(u: UpstreamState, name: string): Promise<boolean> {
    const offers = (): boolean => u.tools?.some((t) => t.name === name) ?? false
    if (offers() || !u.hub.isOnline()) return false
    return (
      (await this.within(this.refresh(u), this.listWaitMs)) === true &&
      !offers()
    )
  }

  // ----------------------------------------------------------- upstreams ---

  /** A request of the gateway's own to an upstream. */
  private ask(
    u: UpstreamState,
    method: string,
    params?: Record<string, unknown>
  ): Promise<JSONRPCMessage | undefined> {
    return u.hub.forward({
      jsonrpc: "2.0",
      id: `gw${++this.counter}`,
      method,
      ...(params ? { params } : {}),
    })
  }

  private connected(u: UpstreamState): void {
    if (this.closed) return
    u.online = true
    u.epoch++
    if (!u.markIntroduced) this.awaitIntroduction(u)
    this.log(`upstream ${u.name}: connected`)
    void this.introduce(u)
  }

  private awaitIntroduction(u: UpstreamState): void {
    u.introduced = new Promise<void>((resolve) => (u.markIntroduced = resolve))
  }

  /** Initialize a newly connected upstream, then learn its tools. */
  private async introduce(u: UpstreamState): Promise<void> {
    const epoch = u.epoch
    const reply = await this.ask(u, "initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "mcp-relay", version: this.version },
    })
    if (epoch !== u.epoch) return
    if (reply && isJSONRPCResultResponse(reply)) {
      const text = (reply.result as { instructions?: unknown }).instructions
      u.instructions =
        typeof text === "string" && text.trim() !== ""
          ? text.slice(0, MAX_INSTRUCTIONS)
          : undefined
      void u.hub.forward({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      })
    } else {
      u.failed = true
      // The code only: an upstream's error text is its own words, not for the log.
      this.log(
        `upstream ${u.name}: initialize failed${reply && isJSONRPCErrorResponse(reply) ? ` (${String(reply.error.code)})` : ""}`
      )
    }
    u.met = true
    u.markIntroduced?.()
    u.markIntroduced = undefined
    await this.refresh(u)
  }

  private notified(u: UpstreamState, n: JSONRPCNotification): void {
    // Logged only if the list really changed (list), so a flood writes nothing.
    if (n.method === "notifications/tools/list_changed")
      void this.refresh(u, true)
  }

  /**
   * Read an upstream's whole tool list and keep it under prefixed names. When
   * it differs from what the gateway had, listeners hear about it. With
   * `again`, a listing already under way is followed by a fresh one, since
   * the change may have come after it started.
   */
  private refresh(u: UpstreamState, again = false): Promise<boolean> {
    // A listing from before the upstream reconnected is discarded when it
    // ends, so it is no use to wait for: start a fresh one.
    if (u.listing && u.listingEpoch === u.epoch) {
      if (!again) return u.listing
      u.relist ??= u.listing.then(() => {
        u.relist = undefined
        return this.refresh(u)
      })
      return u.relist
    }
    const run = this.list(u).finally(() => {
      if (u.listing === run) u.listing = undefined
    })
    u.listing = run
    u.listingEpoch = u.epoch
    return run
  }

  /** Resolves true if the upstream answered and its list was kept. */
  private async list(u: UpstreamState): Promise<boolean> {
    const epoch = u.epoch
    const tools: Tool[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const reply = await this.ask(
        u,
        "tools/list",
        cursor ? { cursor } : undefined
      )
      if (!reply || !isJSONRPCResultResponse(reply)) {
        // It left meanwhile, which is logged; a failure after that would read as one of its next connection.
        if (epoch !== u.epoch) return false
        u.failed = true
        this.log(
          `upstream ${u.name}: tools/list failed${reply && isJSONRPCErrorResponse(reply) ? ` (${String(reply.error.code)})` : ""}`
        )
        return false
      }
      const result = reply.result as { tools?: unknown; nextCursor?: unknown }
      for (const t of Array.isArray(result.tools) ? result.tools : []) {
        const tool = this.prefixed(u, t)
        if (tool && tools.length < MAX_TOOLS) tools.push(tool)
      }
      cursor =
        typeof result.nextCursor === "string" && result.nextCursor !== ""
          ? result.nextCursor
          : undefined
      if (!cursor) break
    }
    if (epoch !== u.epoch || !u.online) return false
    const before = JSON.stringify(u.tools ?? null)
    u.tools = tools
    u.markListed()
    const changed = JSON.stringify(tools) !== before
    if (changed || u.failed)
      this.log(`upstream ${u.name}: ${tools.length} tools`)
    u.failed = false
    if (changed) this.emit(u.name)
    return true
  }

  /** The upstream's tool under its gateway name, or undefined if it cannot be offered. */
  private prefixed(u: UpstreamState, raw: unknown): Tool | undefined {
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof (raw as { name?: unknown }).name !== "string"
    )
      return undefined
    const tool = raw as Tool
    const name = `${u.name}${TOOL_SEPARATOR}${tool.name}`
    if (!TOOL_NAME.test(name)) {
      this.log(
        `upstream ${u.name}: left out a tool whose name is too long or has other characters`
      )
      return undefined
    }
    return { ...tool, name }
  }

  /** Notice upstreams that stopped polling. Their tools stay listed. */
  private check(): void {
    for (const u of this.upstreams.values()) {
      u.hub.tick()
      // Belt and braces: the hub says when it comes online, but if that was
      // missed the upstream would stay unlisted until it next dropped.
      if (!u.online && u.hub.isOnline()) {
        this.connected(u)
        continue
      }
      if (u.online && !u.hub.isOnline()) {
        u.online = false
        u.epoch++
        this.log(`upstream ${u.name}: disconnected`)
      }
    }
  }

  private emit(upstream: string): void {
    for (const listener of this.listeners) {
      try {
        listener(upstream)
      } catch {
        // A listener's failure is its own; the others still hear.
      }
    }
  }
}
