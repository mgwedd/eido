// Synthetic fixtures for the waiting card's batch approval. Imported by tests only.
import type { GatePrepareApproval } from "@eido/schemas"
import type { PendingIntent } from "../../lib/today"

const pending = {
  tier: "approval",
  state: "pending",
  origin: "reactive",
} as const

/** Two proposals that may be batched, then one that may not, oldest first. */
export const batchQueue: readonly PendingIntent[] = [
  {
    ...pending,
    id: "todo-1",
    kind: "things.add_todo",
    createdAt: "2026-10-17T10:00:00.000Z",
    batchEligible: true,
  },
  {
    ...pending,
    id: "reminder-2",
    kind: "apple.reminder_create",
    createdAt: "2026-10-17T11:00:00.000Z",
    batchEligible: true,
  },
  {
    ...pending,
    id: "mail-3",
    kind: "email.send",
    createdAt: "2026-10-17T12:00:00.000Z",
  },
]

export const PAYLOADS: Readonly<Record<string, string>> = {
  "todo-1": JSON.stringify({
    args: {
      notes: "Ask about the deposit.",
      tags: ["home"],
      title: "Call the plumber",
    },
    kind: "things.add_todo",
  }),
  "reminder-2": JSON.stringify({
    args: { list: "Errands", title: "Buy stamps" },
    kind: "apple.reminder_create",
  }),
}

export function batchPrepared(
  intentId: string,
  payloadHash: string
): GatePrepareApproval {
  return {
    intentId,
    kind:
      intentId === "reminder-2" ? "apple.reminder_create" : "things.add_todo",
    party: "eido",
    origin: "reactive",
    state: "pending",
    payload: PAYLOADS[intentId] ?? "{}",
    payloadHash,
    nonce: (intentId === "todo-1" ? "a" : "b").repeat(43),
    documentIds: [],
  }
}
