import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateGateApiError,
  validateGateUndoResult,
  validateGateUndoRunResult,
  type GateNotPutBack,
  type GateUndoRunRequest,
  type GateUndoRunResult,
} from "@eido/schemas"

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

export type UndoOutcome = {
  status: "confirmed" | "going" | "unconfirmed" | "unauthenticated"
  /** What the undo left as it is: some of the item, or, unconfirmed, all of it. */
  notPutBack?: readonly GateNotPutBack[]
}

/**
 * POSTs the empty undo request. Only a 200 whose body is a GateUndoResult for this id is an answer,
 * and its `undone` says whether it is finished; anything else is unconfirmed and the caller re-reads
 * the audit log.
 */
export async function requestUndo(executionId: string): Promise<UndoOutcome> {
  try {
    const response = await tracedFetch(undoUrl(executionId), {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) {
      const refusal = validateGateApiError(await response.json())
      return refusal.ok && refusal.value.code === "changed_since"
        ? { status: "unconfirmed", notPutBack: refusal.value.notPutBack }
        : { status: "unconfirmed" }
    }
    const parsed = validateGateUndoResult(await response.json())
    if (!parsed.ok || parsed.value.id !== executionId)
      return { status: "unconfirmed" }
    const { undone, notPutBack } = parsed.value
    return {
      status: undone ? "confirmed" : "going",
      ...(notPutBack === undefined ? {} : { notPutBack }),
    }
  } catch {
    return { status: "unconfirmed" }
  }
}

const PART: Readonly<Record<GateNotPutBack["field"], string>> = {
  title: "title",
  notes: "notes",
  tags: "tags",
  deadline: "deadline",
  place: "list or day",
  time: "time",
  project: "project",
  status: "status",
}

/** "Not put back: notes, time." */
export const notPutBackText = (parts: readonly GateNotPutBack[]): string =>
  `Not put back: ${parts.map(({ field }) => PART[field]).join(", ")}.`

/** What stood in each part before, where there was something to lose. */
export const stoodBefore = (
  parts: readonly GateNotPutBack[]
): { part: string; before: string }[] =>
  parts.flatMap(({ field, before }) =>
    before ? [{ part: PART[field], before }] : []
  )

const UNDO_RUN_URL = "/api/gate/executions/undo"

type UndoneItem = GateUndoRunResult["items"][number]
export type ChangeUndo = UndoneItem["outcome"]
export type RunUndoOutcome =
  | { status: "answered"; items: UndoneItem[] }
  | { status: "unconfirmed" }
  | { status: "unauthenticated" }

/**
 * Takes back several changes with one request. The gate undoes them newest first and says how each
 * stands; one still `running` when it answers can be asked about again with the same request.
 */
export async function requestUndoRun(
  ids: readonly string[]
): Promise<RunUndoOutcome> {
  const body: GateUndoRunRequest = { ids: [...ids] }
  try {
    const response = await tracedFetch(UNDO_RUN_URL, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) return { status: "unconfirmed" }
    const parsed = validateGateUndoRunResult(await response.json())
    if (!parsed.ok) return { status: "unconfirmed" }
    const answered = new Set(parsed.value.items.map(({ id }) => id))
    return ids.every((id) => answered.has(id))
      ? { status: "answered", items: parsed.value.items }
      : { status: "unconfirmed" }
  } catch {
    return { status: "unconfirmed" }
  }
}

/** What an undone run came to, one sentence for each way it went, and whether to look at it. */
export function undoRunText(outcomes: readonly ChangeUndo[]): {
  text: string
  attention: boolean
} {
  const count = (...which: ChangeUndo[]) =>
    outcomes.filter((outcome) => which.includes(outcome)).length
  const undone = count("undone", "already_undone")
  const running = count("running")
  const missed = count("unavailable")
  const cannot = count("cannot")
  const unknown = count("unknown")
  const parts = [
    undone > 0 ? `${String(undone)} undone.` : "",
    running > 0 ? `${String(running)} still being undone.` : "",
    missed > 0 ? `${String(missed)} not undone. Try again.` : "",
    cannot > 0 ? `${String(cannot)} can no longer be undone.` : "",
    unknown > 0
      ? `${String(unknown)} may or may not be undone. Check in the app.`
      : "",
  ]
  return {
    text: parts.filter((part) => part !== "").join(" "),
    attention: missed + cannot + unknown > 0,
  }
}
