// The core and gate routes the Mail page calls, answered from fixtures, with every call kept.
import { createHash } from "node:crypto"
import type { GatePrepareApproval, Intent } from "@eido/schemas"
import { vi } from "vitest"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import { mailList, preparedRoof, roofThread } from "./fixtures/mail"

type Route = (url: string, body: unknown) => Answer
/** An answer: a body for 200, a Response, a function of the request, or "never" and "down". */
type Answer = Response | "never" | "down" | object | Route

const isRoute = (answer: Answer): answer is Route =>
  typeof answer === "function"

export interface Call {
  method: string
  path: string
  body: unknown
}

export const coreError = (
  status: number,
  code: string,
  rest: object = {}
): Response =>
  Response.json({ error: { code, message: "for logs", ...rest } }, { status })

export const prepared = (
  intentId: string,
  intent: Intent,
  rest: Partial<GatePrepareApproval> = {}
): GatePrepareApproval => {
  const payload = JSON.stringify(sorted(intent))
  return {
    intentId,
    kind: intent.kind,
    origin: "reactive",
    state: "pending",
    payload,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
    nonce: "N".repeat(43),
    documentIds: [],
    ...rest,
  }
}

/** Keys in order, as RFC 8785 has them: the fixtures hold only ASCII keys and small integers. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, sorted(entry)])
  )
}

function settle(answer: Answer, url: string, body: unknown): Promise<Response> {
  if (isRoute(answer)) return settle(answer(url, body), url, body)
  if (answer === "never") return new Promise(() => {})
  if (answer === "down") return Promise.reject(new TypeError("network"))
  return Promise.resolve(
    answer instanceof Response ? answer.clone() : Response.json(answer)
  )
}

/**
 * Stubs `fetch`. `routes` maps "METHOD /path" (no query) to its answer
 * and overrides the defaults: the populated list, the roof thread and its drafts.
 */
export function stubMail(routes: Readonly<Record<string, Answer>> = {}) {
  const calls: Call[] = []
  const all: Record<string, Answer> = {
    "GET /api/core/mail": mailList,
    "GET /api/core/mail/count": { needsReply: 4 },
    "GET /api/core/mail/thread": roofThread,
    "GET /api/core/replies/prepared": { replies: [preparedRoof] },
    "GET /api/gate/passkey/status": {
      enrolled: true,
      revoked: false,
      sessionExpiresAt: null,
    },
    ...routes,
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET"
      const body: unknown =
        typeof init.body === "string" ? JSON.parse(init.body) : undefined
      calls.push({ method, path: url, body })
      const name = `${method} ${url.split("?")[0] ?? url}`
      if (/\/mail\/[0-9a-f]{64}\/signals$/.test(name) && !(name in all))
        return Promise.resolve(Response.json({ signals: [] }))
      return settle(all[name] ?? new Response(null, { status: 404 }), url, body)
    })
  )
  return {
    calls,
    /** The calls to one route, by "METHOD /path". */
    to: (name: string) =>
      calls.filter(
        (call) => `${call.method} ${call.path.split("?")[0] ?? ""}` === name
      ),
  }
}

/** A passkey that signs, or one whose prompt the owner closes. */
export const signs = () =>
  stubPasskey(() => Promise.resolve(new FakeCredential()))
export const cancels = () =>
  stubPasskey(() => Promise.reject(new DOMException("no", "NotAllowedError")))
