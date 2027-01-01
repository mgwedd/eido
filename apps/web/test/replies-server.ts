// The core and gate routes the replies card calls, answered from fixtures.
import { createHash } from "node:crypto"
import type {
  CoreApiTextsClearRequest,
  CoreApiTextsClearResponse,
  GatePrepareApproval,
  Intent,
} from "@eido/schemas"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import { gmail } from "./fixtures/connectors"
import { businesses } from "./fixtures/ledger"
import {
  boatyard,
  ledger,
  mailList,
  preparedFor,
  thread,
  waitingTexts,
} from "./fixtures/replies"
import { answerFetch, type Asked } from "./thing-harness"

/** Keys in order, as RFC 8785 has them: the fixtures hold only ASCII keys and small integers. */
const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, entry]) => [key, sorted(entry)])
        )
      : value

/** What the gate answers when `intent` waits as `i-1`. */
export function waits(
  intent: Intent,
  over: Partial<GatePrepareApproval> = {}
): GatePrepareApproval {
  const payload = JSON.stringify(sorted(intent))
  return {
    intentId: "i-1",
    kind: intent.kind,
    party: "eido",
    origin: "reactive",
    state: "pending",
    payload,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
    nonce: "N".repeat(43),
    documentIds: [],
    ...over,
  }
}

export const proposed = (over: object = {}) => ({
  intentId: "i-1",
  tier: "approval",
  state: "pending",
  activityHref: "/?open=done&intent=i-1",
  created: true,
  kind: "email.reply",
  ...over,
})

export const decided = (execution?: string) => ({
  intentId: "i-1",
  state: "approved",
  ...(execution === undefined ? {} : { execution }),
})

export const history = (...states: string[]) => ({
  intentId: "i-1",
  entries: states.map((to, index) => ({
    at: "2026-10-22T12:00:00.000Z",
    from: index === 0 ? null : (states[index - 1] ?? null),
    to,
    actor: "gate",
  })),
})

export const LIST = "GET /api/core/mail"
export const TEXTS = "GET /api/core/texts/waiting"
export const CLEAR = "POST /api/core/texts/clear"
/** Core's answer when it took every conversation it was asked to sort. */
export const tookAll = (
  request: CoreApiTextsClearRequest
): CoreApiTextsClearResponse => ({
  chats: request.cleared
    ? request.chats.map(({ chat }) => chat)
    : request.chats,
  cleared: request.cleared,
})
export const THREAD = "GET /api/core/mail/thread"
export const PREPARED = "GET /api/core/replies/prepared"
export const PROPOSE = "POST /api/core/replies/draft"
export const NONCE = "POST /api/gate/approvals/i-1/nonce"
export const DECIDE = "POST /api/gate/approvals/i-1/decision"
export const TAP = "POST /api/gate/intents/i-1/tap"
export const HISTORY = "GET /api/gate/approvals/i-1/history"
export const ARCHIVE = "POST /api/core/mail/archive"
export const SENDERS = "PUT /api/core/mail/senders"

type Route = (asked: Asked) => unknown
/** Answers by "METHOD /path": a body, a Response, NETWORK_DOWN, or a function of the request. */
export type Routes = Readonly<Record<string, unknown>>

const isRoute = (answer: unknown): answer is Route =>
  typeof answer === "function"

/** A core with `mailList`, and what a test says instead. Gives every request made. */
export function serve(routes: Routes = {}) {
  const all: Routes = {
    "GET /healthz": () => new Response(null, { status: 204 }),
    "GET /api/core/entities": businesses,
    "GET /api/gate/connector-settings": {
      connectors: [gmail],
      asOf: "2026-10-22T12:00:00.000Z",
    },
    "GET /api/gate/passkey/status": {
      enrolled: true,
      revoked: false,
      sessionExpiresAt: null,
    },
    "GET /api/core/obligations": ({ query }: Asked) => ({
      obligations: query["direction"] === "owed" ? ledger : [boatyard],
      nextOffset: null,
    }),
    [LIST]: mailList,
    // Messages is not set up unless a test says so.
    [TEXTS]: waitingTexts([]),
    [CLEAR]: ({ body }: Asked) => tookAll(body as CoreApiTextsClearRequest),
    [THREAD]: thread,
    [PREPARED]: ({ query }: Asked) => ({
      replies: [preparedFor(Number(query["ids"]))],
    }),
    ...routes,
  }
  const asked = answerFetch((request) => {
    const answer = all[`${request.method} ${request.path}`]
    if (isRoute(answer)) return answer(request)
    if (answer !== undefined)
      return answer instanceof Response ? answer.clone() : answer
    const change = /^\/api\/core\/obligations\/(\d+)\/(\w+)$/.exec(request.path)
    return change === null
      ? undefined
      : {
          id: Number(change[1]),
          status: change[2] === "reopen" ? "open" : "done",
        }
  })
  return {
    asked,
    /** The requests to one route, by "METHOD /path". */
    to: (route: string) =>
      asked.filter(({ method, path }) => `${method} ${path}` === route),
  }
}

/** A passkey that signs, or one whose prompt the owner closes. */
export const signs = () =>
  stubPasskey(() => Promise.resolve(new FakeCredential()))
export const cancels = () =>
  stubPasskey(() => Promise.reject(new DOMException("no", "NotAllowedError")))
