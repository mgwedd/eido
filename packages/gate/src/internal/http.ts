import { chmodSync, lstatSync, unlinkSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import {
  errorFields,
  TRACE_HEADER,
  traceFrom,
  type GateApiError,
  type Logger,
} from "@eido/schemas"
import { withTrace } from "./trace"

// HTTP over a local socket (a Unix domain socket, or a named pipe on Windows), and over one
// loopback TCP port for the phone listener (#85), which `tailscale serve` forwards to. This
// uses node:http, the one exception to "no network libraries beyond fetch": fetch cannot
// target a socket path without a new dependency (ADR 0003).

/** Largest request body the gate reads: 1 MiB. */
export const MAX_BODY_BYTES = 1024 * 1024
// Past this the gate stops draining an oversize body and drops the connection.
const DRAIN_LIMIT_BYTES = 16 * MAX_BODY_BYTES

export type Body = { ok: true; text: string } | { ok: false }

export type GateRequest = {
  method: string
  path: string
  query: URLSearchParams
  /** The Host, Cookie and Content-Type request headers; absent when the request had none. */
  headers: { host?: string; cookie?: string; contentType?: string }
  /** Reads the body; `ok: false` when it is over `limit` bytes, or MAX_BODY_BYTES. */
  body: (limit?: number) => Promise<Body>
  /** Aborts when the client goes away before the reply is sent, such as a long poll it dropped. */
  closed?: AbortSignal
}

export type Reply = {
  status: number
  body: unknown
  /** Extra response headers, such as Set-Cookie. */
  headers?: Readonly<Record<string, string | readonly string[]>>
}

export type Handler = (request: GateRequest) => Promise<Reply> | Reply

/** One record per event in the process's own log file: ids, routes and statuses, never bodies. */
export type Log = Logger

export function apiError(
  status: number,
  code: Exclude<
    GateApiError,
    { rootId: string } | { reason: string } | { notPutBack: unknown }
  >["code"],
  message: string
): Reply {
  const body: GateApiError = { code, message }
  return { status, body }
}

export const NOT_FOUND: Reply = apiError(404, "not_found", "not found")

/** Reads a body up to `limit` bytes; an oversize body is drained and discarded, not buffered. */
export function readBody(
  request: IncomingMessage,
  limit = MAX_BODY_BYTES
): Promise<Body> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > DRAIN_LIMIT_BYTES) {
        request.destroy()
        return
      }
      if (size <= limit) chunks.push(chunk)
    })
    request.on("end", () => {
      resolve(
        size > limit
          ? { ok: false }
          : { ok: true, text: Buffer.concat(chunks).toString("utf8") }
      )
    })
    request.on("error", reject)
    request.on("close", () => {
      if (!request.complete) reject(new Error("request aborted"))
    })
  })
}

function send(response: ServerResponse, reply: Reply, trace: string): void {
  const text = JSON.stringify(reply.body)
  response.writeHead(reply.status, {
    ...reply.headers,
    [TRACE_HEADER]: trace,
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  })
  response.end(text)
}

function firstHeader(value: string | string[] | undefined): string | null {
  return (Array.isArray(value) ? value[0] : value) ?? null
}

/**
 * Wraps a handler: parses the URL, answers every request, and never lets one crash the gate.
 * Each request runs under the trace id its caller sent in `TRACE_HEADER` (a new one when it sent
 * none), logs its start and end with route, status and duration, and answers with the trace id.
 */
export function createGateServer(
  name: string,
  handler: Handler,
  log: Log,
  clock: () => number = () => performance.now()
): Server {
  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://gate.invalid")
    const closed = new AbortController()
    response.on("close", () => {
      if (!response.writableFinished) closed.abort()
    })
    const method = request.method ?? "GET"
    const route = url.pathname
    const trace = traceFrom(firstHeader(request.headers[TRACE_HEADER]))
    const gateRequest: GateRequest = {
      method,
      path: route,
      query: url.searchParams,
      headers: {
        ...(request.headers.host === undefined
          ? {}
          : { host: request.headers.host }),
        ...(request.headers.cookie === undefined
          ? {}
          : { cookie: request.headers.cookie }),
        ...(request.headers["content-type"] === undefined
          ? {}
          : { contentType: request.headers["content-type"] }),
      },
      body: (limit) => readBody(request, limit),
      closed: closed.signal,
    }
    const started = clock()
    const answer = async (): Promise<Reply> => {
      log("request.start", { listener: name, method, route }, "debug")
      try {
        return await handler(gateRequest)
      } catch (error) {
        log("request.failed", {
          listener: name,
          method,
          route,
          status: 500,
          reason: "handler_threw",
          ...errorFields(error),
        })
        return apiError(500, "unavailable", "the gate could not answer")
      }
    }
    void withTrace(trace, answer).then((reply) => {
      withTrace(trace, () =>
        log("request.end", {
          listener: name,
          method,
          route,
          status: reply.status,
          ms: Math.round(clock() - started),
        })
      )
      if (!response.destroyed) send(response, reply, trace)
    })
  })
}

function removeStaleSocket(path: string): void {
  try {
    if (lstatSync(path).isSocket()) unlinkSync(path)
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error
    }
  }
}

/**
 * Listens on a socket path. On macOS and Linux a stale socket file from an earlier run is
 * removed first and the new one gets `mode`; Windows named pipes have neither.
 */
export async function listen(
  server: Server,
  path: string,
  mode: number,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  const unix = platform !== "win32"
  if (unix) removeStaleSocket(path)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(path, () => {
      server.off("error", reject)
      if (unix) chmodSync(path, mode)
      resolve()
    })
  })
}

/** The only addresses the phone listener binds to. */
export const LOOPBACK_HOSTS = ["127.0.0.1", "::1"] as const
export type LoopbackHost = (typeof LOOPBACK_HOSTS)[number]

/** `value` as a loopback address; anything else (a LAN address, `0.0.0.0`, a name) throws. */
export function loopbackHost(value: string): LoopbackHost {
  const host = LOOPBACK_HOSTS.find((candidate) => candidate === value)
  if (host === undefined) {
    throw new Error(
      `the phone listener binds to 127.0.0.1 or ::1 only, not ${JSON.stringify(value)}`
    )
  }
  return host
}

// Each segment is unreserved characters, and never `.` or `..`.
const BASE_PATH = /^(\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)+$/

/** `value` as a base path: empty, or segments like `/api/gate` with no trailing slash, `.` or `..`. */
export function basePath(value: string): string {
  if (value !== "" && !BASE_PATH.test(value)) {
    throw new Error(
      `the base path must look like /api/gate, not ${JSON.stringify(value)}`
    )
  }
  return value
}

/** The Host header a client sends for a loopback listen address. */
export function hostHeader(host: LoopbackHost, port: number): string {
  return host === "::1" ? `[::1]:${String(port)}` : `${host}:${String(port)}`
}

/** Listens on a loopback TCP address (port 0 picks a free one) and resolves to the port. */
export async function listenTcp(
  server: Server,
  host: LoopbackHost,
  port: number
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      server.off("error", reject)
      resolve()
    })
  })
  // listen on a host and port always yields an AddressInfo, never a pipe name.
  const address = server.address() as AddressInfo
  return address.port
}

export function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)))
    server.closeAllConnections()
  })
}
