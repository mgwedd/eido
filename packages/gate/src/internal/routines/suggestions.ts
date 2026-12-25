import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { routineProblem, validateGateRoutine } from "@eido/schemas"
import type { GateRoutine, GateRoutineSuggestion } from "@eido/schemas"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { atomically } from "../transaction"
import { wordsProblem } from "./words"

// Routines a remote assistant suggested (ADR 0026). A suggestion is only something to show the
// owner: no run, list or check reads it, and turning it on is the owner's own signature on a list
// that holds it.

export const MOST_SUGGESTED = 5
/** How long the same suggestion is not taken again after the owner turned it down. */
const DECLINED_MS = 30 * 86_400_000

/** What a routine says, whatever it is called inside eido. */
export type RoutineContent = Omit<GateRoutine, "id" | "on">

export type Suggested =
  /** `again` when the same one waited already. */
  { ok: true; again: boolean } | { ok: false; why: "full" | "declined" }

export const contentOf = ({
  name,
  when,
  steps,
  alert,
  ends,
}: GateRoutine): RoutineContent => ({
  name,
  when,
  steps,
  alert,
  ...(ends === undefined ? {} : { ends }),
})

const contentHash = (party: string, content: RoutineContent) =>
  payloadHash({ party, content })

/**
 * Checks what an assistant wrote as strictly as what the owner signs, and answers with the content
 * or what is wrong with it.
 */
export function checkedContent(
  content: unknown
): { ok: true; content: RoutineContent } | { ok: false; problem: string } {
  const parsed = validateGateRoutine({
    ...(typeof content === "object" ? content : {}),
    id: "suggested",
    on: true,
  })
  if (!parsed.ok)
    return { ok: false, problem: parsed.errors.slice(0, 3).join("; ") }
  const problem = routineProblem(parsed.value) ?? wordsProblem(parsed.value)
  if (problem !== undefined) return { ok: false, problem }
  return { ok: true, content: contentOf(parsed.value) }
}

/** Keeps a suggestion for the owner, once. */
export function suggest(
  db: DatabaseSync,
  party: string,
  content: RoutineContent,
  now: number
): Suggested {
  const hash = contentHash(party, content)
  return atomically(db, () => {
    const same = db
      .prepare(
        "SELECT answer, answered_at FROM routine_suggestions WHERE content_hash = ? ORDER BY rowid DESC LIMIT 1"
      )
      .get(hash)
    if (same !== undefined && same["answer"] === null)
      return { ok: true, again: true }
    if (
      same?.["answer"] === "declined" &&
      Date.parse(String(same["answered_at"])) > now - DECLINED_MS
    )
      return { ok: false, why: "declined" }
    if (suggestedRoutines(db).length >= MOST_SUGGESTED)
      return { ok: false, why: "full" }
    const id = randomUUID()
    const routine: GateRoutine = { id, on: true, ...content }
    db.prepare(
      "INSERT INTO routine_suggestions (id, party, content_hash, payload_json, at) VALUES (?, ?, ?, ?, ?)"
    ).run(id, party, hash, canonicalize(routine), new Date(now).toISOString())
    append(db, {
      actor: "data-plane",
      action: "routine.suggested",
      target: id,
      detailHash: hash,
    })
    return { ok: true, again: false }
  })
}

/** The suggestions the owner has not answered, oldest first. */
export function suggestedRoutines(db: DatabaseSync): GateRoutineSuggestion[] {
  return db
    .prepare(
      "SELECT id, payload_json, at FROM routine_suggestions WHERE answer IS NULL ORDER BY rowid LIMIT ?"
    )
    .all(MOST_SUGGESTED)
    .flatMap((row) => {
      const parsed = validateGateRoutine(
        JSON.parse(String(row["payload_json"]))
      )
      return parsed.ok
        ? [
            {
              id: String(row["id"]),
              at: String(row["at"]),
              routine: parsed.value,
            },
          ]
        : []
    })
}

/** How many suggestions wait for the owner. */
export const suggestedCount = (db: DatabaseSync): number =>
  Number(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM routine_suggestions WHERE answer IS NULL"
      )
      .get()?.["n"]
  )

/** Takes a suggestion away at the owner's word. False when none waits under this id. */
export function declineSuggested(db: DatabaseSync, id: string): boolean {
  return atomically(db, () => {
    const { changes } = db
      .prepare(
        "UPDATE routine_suggestions SET answer = 'declined', answered_at = ? WHERE id = ? AND answer IS NULL"
      )
      .run(new Date().toISOString(), id)
    if (Number(changes) === 0) return false
    append(db, {
      actor: "owner",
      action: "routine.suggestion_declined",
      target: id,
      detailHash: payloadHash({ id }),
    })
    return true
  })
}

/** A suggestion whose routine the owner turned on, as it was or changed, waits no longer. */
export function takeSuggested(
  db: DatabaseSync,
  routines: readonly GateRoutine[],
  now: string
): void {
  const answer = db.prepare(
    "UPDATE routine_suggestions SET answer = 'on', answered_at = ? WHERE id = ? AND answer IS NULL"
  )
  for (const { id } of routines) answer.run(now, id)
}
