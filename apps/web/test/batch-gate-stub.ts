// The gate routes the waiting card calls during a batch approval, answered from fixtures.
import { createHash } from "node:crypto"
import { vi } from "vitest"
import type { PendingIntent } from "../lib/today"
import { PAYLOADS, batchPrepared, batchQueue } from "./fixtures/queue-batch"

export type BatchGate = {
  nonce?: "ok" | "never" | "unreachable" | "hash-mismatch"
  /** What the pending list holds; the default has two proposals that may be batched. */
  intents?: readonly PendingIntent[]
  /** How many wait in all, when the gate lists only the newest. */
  total?: number
  /** Payload texts by intent, instead of the fixtures' own. */
  payloads?: Readonly<Record<string, string>>
  /** The proposal the gate takes no tap for, and so none for those with it. */
  refusesTap?: string
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

export function hashOf(intentId: string): string {
  return sha256(PAYLOADS[intentId] ?? "")
}

export function stubBatchGate({
  nonce = "ok",
  intents = batchQueue,
  total,
  payloads = {},
  refusesTap,
}: BatchGate = {}) {
  const impl = (url: string) => {
    if (url.endsWith("/passkey/status"))
      return Promise.resolve(
        Response.json({ enrolled: true, sessionExpiresAt: null })
      )
    if (url.endsWith("/approvals"))
      return Promise.resolve(Response.json({ intents, total }))
    const prepare = /\/approvals\/([^/]+)\/nonce$/.exec(url)?.[1]
    if (prepare !== undefined) {
      if (nonce === "never") return new Promise<Response>(() => {})
      if (nonce === "unreachable")
        return Promise.reject(new TypeError("network"))
      const payload = payloads[prepare] ?? PAYLOADS[prepare] ?? "{}"
      return Promise.resolve(
        Response.json({
          ...batchPrepared(
            prepare,
            nonce === "hash-mismatch" ? "0".repeat(64) : sha256(payload)
          ),
          payload,
        })
      )
    }
    if (url.endsWith("/intents/tap"))
      return Promise.resolve(
        Response.json(
          {
            code: "batch_refused",
            message: "refused",
            reason: "ineligible",
            intentId: refusesTap,
          },
          { status: 409 }
        )
      )
    const tapped = /\/intents\/([^/]+)\/tap$/.exec(url)?.[1]
    if (tapped !== undefined)
      return Promise.resolve(
        Response.json({
          intentId: tapped,
          state: "approved",
          nudge: false,
          execution: "executed",
        })
      )
    return Promise.resolve(new Response(null, { status: 404 }))
  }
  const fetchMock = vi.fn(impl)
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const find = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(text)
  )

/** True once a button whose text holds this is on screen and enabled. */
export const ready = (container: HTMLElement, text: string) =>
  find(container, text)?.hasAttribute("disabled") === false

export function press(container: HTMLElement, text: string): void {
  const button = find(container, text)
  if (button === undefined) throw new Error(`no "${text}" button`)
  button.click()
}

export function tick(container: HTMLElement, intentId: string): void {
  // The checkbox's own input: happy-dom toggles a wrapped checkbox twice when its span is clicked.
  const box = container.querySelector(
    `[data-batch-item="${intentId}"] ~ input[type="checkbox"]`
  )
  if (!(box instanceof HTMLElement)) throw new Error(`no box for ${intentId}`)
  box.click()
}
