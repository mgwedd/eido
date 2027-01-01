// Core's and the gate's routes behind the inbox card, as one small mailbox that keeps its state.
import { createHash } from "node:crypto"
import { act } from "react"
import { vi } from "vitest"
import {
  validateCoreApiCatchUpClearRequest,
  validateCoreApiCatchUpUpdate,
  type CoreApiCatchUp,
  type CoreApiCatchUpMessages,
  type CoreApiCatchUpUpdate,
  type CoreApiError,
  type GateMailSortSenders,
  type GateMailSortStatus,
  type GatePrepareApproval,
} from "@eido/schemas"
import { sortPayload, sortStatus } from "./fixtures/inbox"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

type Call = { method: string; path: string; body: unknown }
type Part = Parameters<typeof sortStatus>[2] & object

export const coreError = (
  status: number,
  code: CoreApiError["error"]["code"]
): Response =>
  Response.json({ error: { code, message: "refused" } }, { status })

/** An answer for one route, in place of the usual one. `offline` is fetch's own failure. */
type Plain = Response | "offline" | "never"
/** A function runs when it is asked for, to change the mailbox at that moment. */
export type Answer = Plain | (() => Plain | Promise<Response>)

export class FakeInbox {
  data: CoreApiCatchUp
  readonly sorts = new Map<string, GateMailSortStatus>()
  /** What the gate lists: what it had when the card opened. */
  listed: string[] = []
  readonly payloads = new Map<string, string>()
  readonly calls: Call[] = []
  readonly answers = new Map<string, Answer[]>()
  private readonly routes = new Map<string, () => Response>()
  readonly pages = new Map<string, CoreApiCatchUpMessages>()
  /** The gate's pages of a batch's senders, by path. */
  readonly senderPages = new Map<string, GateMailSortSenders>()
  /** The accounts a clear is split over: each part becomes one approval. */
  split: (groups: Part) => { connector: string; groups: Part }[] = (groups) => [
    { connector: "proton-mail", groups },
  ]
  /** What the gate does with an approval once it has the signature. */
  onApproved: (intentId: string) => void = (intentId) => {
    this.set(intentId, { state: "running" })
  }
  /** What core has on its next read, after an edit or a batch. */
  onUpdate: (update: CoreApiCatchUpUpdate) => void = () => {}
  onRead: () => void = () => {}
  enrolled = true

  constructor(data: CoreApiCatchUp) {
    this.data = data
    vi.stubGlobal("fetch", vi.fn(this.fetch))
  }

  /** Answers `METHOD /path` with these, one call after another, then as usual again. */
  answer(route: string, ...answers: Answer[]): void {
    this.answers.set(route, answers)
  }

  /** Answers a route the card itself does not use, every time. */
  always(route: string, respond: () => Response): void {
    this.routes.set(route, respond)
  }

  set(intentId: string, change: Partial<GateMailSortStatus>): void {
    const status = this.sorts.get(intentId)
    if (status === undefined) throw new Error(`no batch ${intentId}`)
    this.sorts.set(intentId, { ...status, ...change })
  }

  /** Puts batches in the gate, which lists them, as after a reload. */
  has(...statuses: GateMailSortStatus[]): void {
    for (const status of statuses) {
      this.sorts.set(status.intentId, status)
      this.payloads.set(
        status.intentId,
        sortPayload(
          status.groups.map(({ name, count, change }) => ({
            name,
            count,
            change,
          })),
          status.connector
        )
      )
    }
    this.listed = statuses.map(({ intentId }) => intentId)
  }

  bodies(route: string): unknown[] {
    return this.calls
      .filter(({ method, path }) => `${method} ${path}` === route)
      .map(({ body }) => body)
  }

  private readonly fetch = (
    url: string,
    init?: RequestInit
  ): Promise<Response> => {
    const method = init?.method ?? "GET"
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    this.calls.push({ method, path: url, body })
    const next = this.answers.get(`${method} ${url}`)?.shift()
    const own = typeof next === "function" ? next() : next
    if (own === "offline") return Promise.reject(new TypeError("network"))
    if (own === "never") return new Promise<Response>(() => {})
    if (own instanceof Promise) return own
    return Promise.resolve(own ?? this.usual(`${method} ${url}`, body))
  }

  private usual(route: string, body: unknown): Response {
    const added = this.routes.get(route)
    if (added !== undefined) return added()
    if (route === "GET /api/core/catch-up") return Response.json(this.data)
    if (route === "POST /api/core/catch-up/read") {
      this.onRead()
      return new Response(null, { status: 202 })
    }
    if (route === "PUT /api/core/catch-up") {
      const update = validateCoreApiCatchUpUpdate(body)
      if (!update.ok) return coreError(400, "invalid")
      this.onUpdate(update.value)
      return new Response(null, { status: 204 })
    }
    if (route === "POST /api/core/catch-up/clear") return this.clear(body)
    const page = /^GET (\/api\/core\/catch-up\/groups\/.*)$/.exec(route)?.[1]
    if (page !== undefined) {
      const found = this.pages.get(page)
      return found === undefined
        ? coreError(404, "not_found")
        : Response.json(found)
    }
    if (route === "GET /api/gate/passkey/status")
      return Response.json({
        enrolled: this.enrolled,
        revoked: false,
        sessionExpiresAt: null,
      })
    if (route === "POST /api/gate/approvals/batch/decision") {
      const ids = (body as { items: { intentId: string }[] }).items.map(
        ({ intentId }) => intentId
      )
      for (const id of ids) this.onApproved(id)
      return Response.json({
        state: "approved",
        nudge: false,
        items: ids.map((intentId) => ({ intentId, execution: "running" })),
      })
    }
    const [, id = "", action] =
      /^POST \/api\/gate\/approvals\/([^/]+)\/(nonce|decision)$/.exec(route) ??
      []
    if (action === "nonce") return Response.json(this.prepared(id))
    if (action === "decision") {
      const { decision } = body as { decision: "approved" | "rejected" }
      if (decision === "approved") this.onApproved(id)
      else this.set(id, { state: "rejected" })
      return Response.json({
        intentId: id,
        state: decision,
        ...(decision === "approved" ? { execution: "running" } : {}),
      })
    }
    if (route === "GET /api/gate/mail/sort")
      return Response.json({ intentIds: this.listed })
    const sort = /^GET \/api\/gate\/mail\/sort\/([^/]+)$/.exec(route)?.[1]
    const status = sort === undefined ? undefined : this.sorts.get(sort)
    if (status !== undefined) return Response.json(status)
    const listed = this.senderPages.get(route.replace(/^GET /, ""))
    if (listed !== undefined) return Response.json(listed)
    if (/^POST \/api\/gate\/mail\/sort\/[^/]+\/(stop|undo)$/.test(route))
      return Response.json({}, { status: 202 })
    return new Response(null, { status: 404 })
  }

  private clear(body: unknown): Response {
    const request = validateCoreApiCatchUpClearRequest(body)
    if (!request.ok) return coreError(400, "invalid")
    for (const { id, digest } of request.value.groups)
      if (this.data.groups.find((g) => g.id === id)?.digest !== digest)
        return coreError(409, "changed")
    const groups = request.value.groups.map(({ id, count, change }) => ({
      name: this.data.groups.find((group) => group.id === id)?.name ?? id,
      count,
      change,
    }))
    const intents = this.split(groups).map((part, index) => {
      const intentId = `sort-${this.sorts.size + 1}`
      this.sorts.set(
        intentId,
        sortStatus(intentId, { connector: part.connector }, part.groups)
      )
      this.payloads.set(intentId, sortPayload(part.groups, part.connector))
      return {
        intentId,
        account: `account-${index}@example.invalid`,
        count: part.groups.reduce((sum, group) => sum + group.count, 0),
      }
    })
    return Response.json({ intents }, { status: 201 })
  }

  private prepared(intentId: string): GatePrepareApproval {
    const payload = this.payloads.get(intentId) ?? "{}"
    return {
      intentId,
      kind: "email.sort",
      party: "eido",
      origin: "reactive",
      state: "pending",
      payload,
      payloadHash: createHash("sha256")
        .update(canonical(payload))
        .digest("hex"),
      nonce: "n".repeat(43),
      documentIds: [],
    }
  }
}

/** Sorted keys, which is all RFC 8785 asks of these payloads. */
export function canonical(payload: string): string {
  const sort = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sort)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, inner]) => [key, sort(inner)])
          )
        : value
  return JSON.stringify(sort(JSON.parse(payload)))
}

class FakeAssertionResponse {
  authenticatorData = new Uint8Array([1]).buffer
  clientDataJSON = new Uint8Array([2]).buffer
  signature = new Uint8Array([3]).buffer
}
class FakeCredential {
  rawId = new Uint8Array([9]).buffer
  response = new FakeAssertionResponse()
}

/** The device's passkey prompt: it signs, unless the test says otherwise. */
export function stubPasskey(
  get: () => Promise<unknown> = () => Promise.resolve(new FakeCredential())
) {
  vi.stubGlobal("AuthenticatorAssertionResponse", FakeAssertionResponse)
  vi.stubGlobal("PublicKeyCredential", FakeCredential)
  const prompt = vi.fn(get)
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get: prompt },
  })
  return prompt
}

export const nameOf = (element: Element): string =>
  element.getAttribute("aria-label") ?? (element.textContent ?? "").trim()

/** The control a screen reader calls by this name. */
export function control(root: ParentNode, name: string): HTMLElement {
  const found = [
    ...root.querySelectorAll<HTMLElement>(
      'button, a, select, input, [role="switch"]'
    ),
  ].find((element) => nameOf(element) === name)
  if (found === undefined) throw new Error(`no control named "${name}"`)
  return found
}

export const has = (root: ParentNode, name: string): boolean => {
  try {
    control(root, name)
    return true
  } catch {
    return false
  }
}

export async function step(action: () => void): Promise<void> {
  await act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

export async function choose(
  root: ParentNode,
  name: string,
  value: string
): Promise<void> {
  const select = control(root, name) as HTMLSelectElement
  await step(() => {
    select.value = value
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

export async function type(input: HTMLInputElement, text: string) {
  await step(() => {
    // Through the prototype, or React takes the value for one it set itself.
    Reflect.set(HTMLInputElement.prototype, "value", text, input)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
