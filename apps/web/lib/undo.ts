import { tracedFetch } from "@/lib/traced-fetch"
import { validateGateUndoResult } from "@eido/schemas"

/** The gate's undo route for one execution; the id is the executed intent's id. */
export const undoUrl = (executionId: string) =>
  `/api/gate/executions/${encodeURIComponent(executionId)}/undo`

/**
 * One undo control's state. `undone` comes only from a confirmed gate response;
 * `going` is an undo the gate took and is still working on, such as thousands of emails; the next
 * read of the list says how it ended. `failed` covers every unconfirmed answer (refused, network,
 * unreadable).
 */
export type UndoState = "idle" | "undoing" | "going" | "undone" | "failed"
export type UndoEvent = "start" | "confirmed" | "going" | "unconfirmed"

/** Pure transitions. A start while undoing or undone does nothing, so a second click issues no call. */
export function nextUndoState(state: UndoState, event: UndoEvent): UndoState {
  switch (event) {
    case "start":
      return state === "idle" || state === "failed" ? "undoing" : state
    case "confirmed":
      return state === "undoing" ? "undone" : state
    case "going":
      return state === "undoing" ? "going" : state
    case "unconfirmed":
      return state === "undoing" ? "failed" : state
  }
}

export type UndoOutcome =
  "confirmed" | "going" | "unconfirmed" | "unauthenticated"

/**
 * POSTs the empty undo request. Only a 200 whose body is a GateUndoResult for this id
 * is an answer, and its `undone` says whether it is finished; anything else is unconfirmed and the caller re-reads the audit log.
 */
export async function requestUndo(executionId: string): Promise<UndoOutcome> {
  try {
    const response = await tracedFetch(undoUrl(executionId), {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    if (response.status === 401) return "unauthenticated"
    if (!response.ok) return "unconfirmed"
    const parsed = validateGateUndoResult(await response.json())
    if (!parsed.ok || parsed.value.id !== executionId) return "unconfirmed"
    return parsed.value.undone ? "confirmed" : "going"
  } catch {
    return "unconfirmed"
  }
}
