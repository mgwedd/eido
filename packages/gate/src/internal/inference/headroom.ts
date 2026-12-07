import { request as httpRequest } from "node:http"
import type { OutgoingHttpHeaders, RequestOptions } from "node:http"
import { isAbsolute } from "node:path"
import { LOOPBACK_HOSTS, hostHeader } from "../http"
import type { LoopbackHost } from "../http"

// The optional local Headroom proxy (`headroom proxy`, ADR 0012 decisions 6 and 7). A bucket
// with `headroomProxy: true` has its vendor request sent to Headroom on loopback instead of to
// the vendor host. Headroom compresses it and forwards it with the same key header, so the key
// and the prompt text pass through a local process outside the gate. The gate talks plain HTTP
// to it, over loopback TCP or a Unix socket, and nothing else: no MCP, no dependency.

export const HEADROOM_URL_ENV = "EIDO_HEADROOM_URL"
export const HEADROOM_SOCKET_ENV = "EIDO_HEADROOM_SOCKET"
const DEFAULT_PORT = 8787

export type HeadroomAddress =
  | { kind: "tcp"; host: LoopbackHost; port: number }
  | { kind: "unix"; socketPath: string }

const BAD_URL = (value: string) =>
  new Error(
    `${HEADROOM_URL_ENV} must be http://127.0.0.1 or http://[::1] with an optional port (loopback only), not ${JSON.stringify(value)}`
  )

function tcpAddress(value: string): HeadroomAddress {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw BAD_URL(value)
  }
  const host = url.hostname === "[::1]" ? "::1" : url.hostname
  const loopback = LOOPBACK_HOSTS.find((candidate) => candidate === host)
  if (
    url.protocol !== "http:" ||
    loopback === undefined ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw BAD_URL(value)
  const port = url.port === "" ? DEFAULT_PORT : Number(url.port)
  return { kind: "tcp", host: loopback, port }
}

/**
 * Where the gate reaches Headroom: `EIDO_HEADROOM_SOCKET` (an absolute Unix socket path), or
 * `EIDO_HEADROOM_URL` (loopback only), or `http://127.0.0.1:8787`, `headroom proxy`'s default.
 * Any other address throws, so the gate refuses to start rather than send a vendor key off the
 * host.
 */
export function headroomAddress(
  env: Readonly<Record<string, string | undefined>>
): HeadroomAddress {
  const url = env[HEADROOM_URL_ENV] ?? ""
  const socketPath = env[HEADROOM_SOCKET_ENV] ?? ""
  if (url !== "" && socketPath !== "")
    throw new Error(
      `${HEADROOM_URL_ENV} and ${HEADROOM_SOCKET_ENV} are alternatives: set one`
    )
  if (socketPath !== "") {
    if (!isAbsolute(socketPath))
      throw new Error(`${HEADROOM_SOCKET_ENV} must be an absolute path`)
    return { kind: "unix", socketPath }
  }
  return tcpAddress(url === "" ? `http://127.0.0.1:${DEFAULT_PORT}` : url)
}

/** Nothing answered: refused, no such socket, or reset before a reply. The gate then goes direct. */
export class HeadroomUnreachable extends Error {
  constructor() {
    super("Headroom did not answer")
    this.name = "HeadroomUnreachable"
  }
}

/** Headroom accepted the request and then did not answer in time. */
export class HeadroomTimeout extends Error {
  constructor() {
    super("Headroom did not reply in time")
    this.name = "HeadroomTimeout"
  }
}

export type HttpResult = { status: number; text: string }

/** A reply larger than this is cut off and read as unreachable: no vendor reply is this large. */
const MAX_REPLY_BYTES = 2 * 1024 * 1024

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "ECONNRESET",
  "EACCES",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
])

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined
}

function classify(error: unknown): Error {
  const code = errorCode(error)
  if (code !== undefined && UNREACHABLE_CODES.has(code))
    return new HeadroomUnreachable()
  if (
    code === "ABORT_ERR" ||
    (error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError"))
  )
    return new HeadroomTimeout()
  return new HeadroomUnreachable()
}

/** One HTTP exchange with Headroom. `host` is the loopback name Headroom's own guard requires. */
export function headroomExchange(
  address: HeadroomAddress,
  options: {
    method: "GET" | "POST"
    path: string
    headers?: Readonly<Record<string, string>>
    body?: string
    timeoutMs: number
  }
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: OutgoingHttpHeaders = {
      ...options.headers,
      host:
        address.kind === "tcp"
          ? hostHeader(address.host, address.port)
          : "localhost",
      ...(options.body === undefined
        ? {}
        : { "content-length": Buffer.byteLength(options.body) }),
    }
    const requestOptions: RequestOptions = {
      method: options.method,
      path: options.path,
      headers,
      signal: AbortSignal.timeout(options.timeoutMs),
      ...(address.kind === "unix"
        ? { socketPath: address.socketPath }
        : { host: address.host, port: address.port }),
    }
    const req = httpRequest(requestOptions, (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_REPLY_BYTES) {
          response.destroy()
          reject(new HeadroomUnreachable())
          return
        }
        chunks.push(chunk)
      })
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          text: Buffer.concat(chunks).toString("utf8"),
        })
      )
      response.on("error", (error) => reject(classify(error)))
    })
    req.on("error", (error) => reject(classify(error)))
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

// Headroom's CCR markers (0.45.0, `headroom/parser.py`): `<<ccr:HASH,type,size>>` in the text,
// and the older bracket form that ends in `hash=HASH`. Only the first is replaced: the other
// sits inside a sentence of Headroom's own, so the gate does not guess where it ends.
const CCR_MARKER = /<<ccr:([0-9a-f]{8,64})(?:,[^>]*)?>>/g
const OTHER_MARKER = /Retrieve (?:more|original): hash=/

/** Retrievals per reply: a reply naming more distinct markers is resent direct. */
export const MAX_RETRIEVALS = 8

export type Resolution =
  { ok: true; text: string; retrievals: number } | { ok: false }

function originalOf(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "original_content" in parsed &&
      typeof parsed.original_content === "string" &&
      parsed.original_content !== ""
    )
      return parsed.original_content
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Puts back the text Headroom replaced with a marker, through `GET /v1/retrieve/{hash}` on the
 * address the request went to. A retrieved original is accepted only when it is a piece of the
 * text the gate itself sent (`sent`, already checked before compression): Headroom's store
 * holds every client's content, so a hash for anything else, which a model could name by
 * accident or on purpose, is never put into a reply. Any marker the gate cannot resolve this
 * way makes the whole reply unresolved, and the caller resends direct. Headroom 0.45.0 answers
 * retrieval only to a TCP peer on loopback, so a Unix socket resolves nothing.
 */
export async function resolveMarkers(
  address: HeadroomAddress,
  text: string,
  sent: readonly string[],
  timeoutMs: number
): Promise<Resolution> {
  if (OTHER_MARKER.test(text)) return { ok: false }
  const hashes = new Set<string>()
  for (const match of text.matchAll(CCR_MARKER)) {
    const hash = match[1]
    if (hash !== undefined) hashes.add(hash)
  }
  if (hashes.size === 0) return { ok: true, text, retrievals: 0 }
  if (address.kind !== "tcp" || hashes.size > MAX_RETRIEVALS)
    return { ok: false }
  const originals = new Map<string, string>()
  for (const hash of hashes) {
    let result: HttpResult
    try {
      result = await headroomExchange(address, {
        method: "GET",
        path: `/v1/retrieve/${hash}`,
        timeoutMs,
      })
    } catch {
      return { ok: false }
    }
    const original = result.status === 200 ? originalOf(result.text) : undefined
    if (
      original === undefined ||
      !sent.some((piece) => piece.includes(original))
    )
      return { ok: false }
    originals.set(hash, original)
  }
  return {
    ok: true,
    text: text.replace(
      CCR_MARKER,
      (marker, hash: string) => originals.get(hash) ?? marker
    ),
    retrievals: originals.size,
  }
}
