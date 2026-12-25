// Synthetic fixtures for proposals that name a Things to-do by id. Imported by tests only.
import type { CoreApiThingsTodos, GatePrepareApproval } from "@eido/schemas"
import type { PendingIntent } from "../../lib/today"

const pending = {
  tier: "approval",
  state: "pending",
  origin: "reactive",
} as const

export const todoQueue: readonly PendingIntent[] = [
  {
    ...pending,
    id: "done-1",
    kind: "things.complete_todo",
    thingsTodoId: "todo-ferns",
    createdAt: "2026-10-17T10:00:00.000Z",
    batchEligible: true,
  },
  {
    ...pending,
    id: "plan-2",
    kind: "things.schedule_todo",
    thingsTodoId: "todo-bins",
    createdAt: "2026-10-17T11:00:00.000Z",
    batchEligible: true,
  },
]

export const todoEdit: PendingIntent = {
  ...pending,
  id: "edit-3",
  kind: "things.update_todo",
  thingsTodoId: "todo-hedge",
  createdAt: "2026-10-17T12:00:00.000Z",
  batchEligible: true,
}

export const TODO_PAYLOADS: Readonly<Record<string, string>> = {
  "done-1": '{"args":{"id":"todo-ferns"},"kind":"things.complete_todo"}',
  "edit-3":
    '{"args":{"id":"todo-hedge","notes":"Before the frost."},"kind":"things.update_todo"}',
  "plan-2":
    '{"args":{"id":"todo-bins","when":"2020-01-06"},"kind":"things.schedule_todo"}',
}

export function todoPrepared(
  intentId: string,
  payloadHash: string
): GatePrepareApproval {
  return {
    intentId,
    kind:
      [...todoQueue, todoEdit].find(({ id }) => id === intentId)?.kind ?? "",
    party: "eido",
    origin: "reactive",
    state: "pending",
    payload: TODO_PAYLOADS[intentId] ?? "{}",
    payloadHash,
    nonce: "n".repeat(43),
    documentIds: [],
  }
}

export const namedTodos: CoreApiThingsTodos = {
  todos: [
    { id: "todo-ferns", title: "Water the ferns", status: "completed" },
    { id: "todo-bins", title: "Take the bins out", status: "open" },
  ],
}
