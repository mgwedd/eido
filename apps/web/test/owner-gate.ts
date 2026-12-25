import { createHash } from "node:crypto"
import { vi } from "vitest"

// A stand-in for the gate's owner-signed settings routes. It prepares ceremonies with node's own
// hashing, not the page's, so a page that hashed wrongly would refuse to sign here.

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, inner]) => [key, sorted(inner)])
  )
}

/** The hash of a setting as the gate makes it: what a change names as the one it replaces. */
export const settingHash = (value: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify(sorted(value)))
    .digest("hex")

const NONCE = "N".repeat(43)

/** What the gate answers to `<path>/prepare` for `settings` on `target`. */
export function preparedSettings(target: string, settings: unknown) {
  const payloadHash = settingHash(settings)
  const challenge = createHash("sha256")
    .update(
      JSON.stringify([
        "eido.control.v1",
        "policy.set",
        target,
        "ctl-9",
        payloadHash,
        NONCE,
      ])
    )
    .digest("base64url")
  return {
    purpose: "policy.set",
    target,
    id: "ctl-9",
    payloadHash,
    nonce: NONCE,
    challenge,
    settings,
  }
}

export type GateCall = { method: string; path: string; body: unknown }
type Answer = Response | ((call: GateCall) => Response)

/** One part of what was sent, for a prepare that answers with it. */
export function sentPart(body: unknown, part: string): unknown {
  if (typeof body !== "object" || body === null)
    throw new Error("nothing was sent")
  return Reflect.get(body, part)
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

/** Stubs `fetch` with an answer per gate path, and records the calls. */
export function stubOwnerGate(
  answers: Readonly<Record<string, Answer>>
): GateCall[] {
  const calls: GateCall[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      const call: GateCall = {
        method: init.method ?? "GET",
        path: url.replace("/api/gate", ""),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      }
      calls.push(call)
      const answer = answers[call.path]
      if (answer === undefined) return Promise.reject(new TypeError("network"))
      return Promise.resolve(
        typeof answer === "function" ? answer(call) : answer.clone()
      )
    })
  )
  return calls
}

/** The answers that let the owner step up: options, then the session. */
export const STEP_UP: Readonly<Record<string, Answer>> = {
  "/auth/step-up/options": json(200, {
    challenge: "A".repeat(43),
    rpId: "eido.example.invalid",
    expiresAt: "2030-01-01T00:00:00.000Z",
  }),
  "/auth/step-up": json(200, { expiresAt: "2030-01-01T00:00:00.000Z" }),
}
