import { createServer } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import { withTrace } from "@eido/gate"
import {
  errorFields,
  TRACE_HEADER,
  traceFrom,
  type Logger,
} from "@eido/schemas"
import type { ApiHandler } from "./handler"
import { MAX_BODY_BYTES } from "./handler"

/** Reads at most MAX_BODY_BYTES + 1 bytes, so an oversized body is detectable without buffering it all. */
async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_BODY_BYTES) return null
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/** The first value of a request header, or null. */
function firstHeader(value: string | string[] | undefined): string | null {
  return (Array.isArray(value) ? value[0] : value) ?? null
}

const ignore = (): void => undefined

/**
 * Writes a server-sent event stream as it is produced and ends the response. A client that
 * disconnects cancels the stream, which stops the writer.
 */
async function pipeStream(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse
): Promise<void> {
  const reader = body.getReader()
  res.once("close", () => void reader.cancel().catch(ignore))
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!res.destroyed) res.write(value)
  }
  res.end()
}

/** Never logs anything: for a server started without a log. */
const silent: Logger = () => undefined

/**
 * Node adapter for the handler. The caller picks the address and calls `listen`: core has no
 * credentials and no auth of its own, so it must listen on loopback or a private interface only,
 * with that address in the handler's `allowedHosts`.
 *
 * Each request runs under the trace id its caller sent in `TRACE_HEADER` (a new one when it sent
 * none), so the gate calls it makes carry the same id; its start, end and any failure are logged
 * with route, status and duration, and the response names the trace id.
 */
export function createApiServer(
  handler: ApiHandler,
  log: Logger = silent,
  clock: () => number = () => performance.now()
): Server {
  return createServer((req, res) => {
    const method = req.method ?? "GET"
    const route = new URL(req.url ?? "/", "http://core.invalid").pathname
    const trace = traceFrom(firstHeader(req.headers[TRACE_HEADER]))
    const started = clock()
    const answer = async (): Promise<Response> => {
      log("request.start", { method, route }, "debug")
      const hasBody = method !== "GET" && method !== "HEAD"
      const body = hasBody ? await readBody(req) : undefined
      if (body === null)
        return new Response(
          JSON.stringify({
            error: {
              code: "payload_too_large",
              message: "request body too large",
            },
          }),
          { status: 413, headers: { "content-type": "application/json" } }
        )
      const headers = new Headers()
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, [value].flat().join(", "))
      }
      const url = new URL(
        req.url ?? "/",
        `http://${req.headers.host ?? "localhost"}`
      )
      return handler(
        new Request(url, {
          method,
          headers,
          ...(body ? { body: new Uint8Array(body) } : {}),
        })
      )
    }
    const end = (status: number) =>
      log("request.end", {
        method,
        route,
        status,
        ms: Math.round(clock() - started),
      })
    void withTrace(trace, async () => {
      try {
        const response = await answer()
        res.writeHead(response.status, {
          ...Object.fromEntries(response.headers.entries()),
          [TRACE_HEADER]: trace,
        })
        if (
          response.body !== null &&
          response.headers.get("content-type") === "text/event-stream"
        ) {
          // Headers go out now, so the caller knows the stream is open before the first event.
          res.flushHeaders()
          await pipeStream(response.body, res)
        } else {
          res.end(Buffer.from(await response.arrayBuffer()))
        }
        end(response.status)
      } catch (error) {
        log("request.failed", {
          method,
          route,
          status: 500,
          reason: "handler_threw",
          ...errorFields(error),
        })
        end(500)
        if (!res.headersSent)
          res.writeHead(500, {
            "content-type": "application/json",
            [TRACE_HEADER]: trace,
          })
        res.end(
          JSON.stringify({
            error: { code: "internal", message: "internal error" },
          })
        )
      }
    })
  })
}
