// The gate routes the Queue page calls during a batch approval, answered from fixtures.
import { createHash } from "node:crypto"
import { vi } from "vitest"
import type { PendingIntent } from "../lib/today"
import { PAYLOADS, batchPrepared, batchQueue } from "./fixtures/queue-batch"

export type BatchGate = {
  nonce?: "ok" | "never" | "unreachable" | "hash-mismatch"
  /** What the pending list holds; the default has two proposals that may be batched. */
  intents?: readonly PendingIntent[]
}

export function hashOf(intentId: string): string {
  return createHash("sha256")
    .update(PAYLOADS[intentId] ?? "")
    .digest("hex")
}

export function stubBatchGate({
  nonce = "ok",
  intents = batchQueue,
}: BatchGate = {}) {
  const impl = (url: string) => {
    if (url.endsWith("/passkey/status"))
      return Promise.resolve(
        Response.json({ enrolled: true, sessionExpiresAt: null })
      )
    if (url.endsWith("/approvals"))
      return Promise.resolve(Response.json({ intents }))
    const prepare = /\/approvals\/([^/]+)\/nonce$/.exec(url)?.[1]
    if (prepare !== undefined) {
      if (nonce === "never") return new Promise<Response>(() => {})
      if (nonce === "unreachable")
        return Promise.reject(new TypeError("network"))
      return Promise.resolve(
        Response.json(
          batchPrepared(
            prepare,
            nonce === "hash-mismatch" ? "0".repeat(64) : hashOf(prepare)
          )
        )
      )
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  }
  const fetchMock = vi.fn(impl)
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const find = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.startsWith(text)
  )

/** True once a button whose text starts so is on screen and enabled. */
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
