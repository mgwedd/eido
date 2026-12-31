import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { routineProblem, validateGateRoutine } from "@eido/schemas"
import type {
  GateRoutine,
  GateRoutineSuggestion,
  KnownPerson,
} from "@eido/schemas"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { filledInNote, filledInPeople } from "../stand-ins/card-note"
import { atomically } from "../transaction"
import { wordsProblem } from "./words"

// Routines a remote assistant suggested (ADR 0028). A suggestion is only something to show the
// owner: no run, list or check reads it, and turning it on is the owner's own tap on a list that
// holds it.

/** The most suggestions of one party that wait. */
export const MOST_SUGGESTED = 5
/** The most the owner is shown at once, the oldest first. */
const MOST_SHOWN = 20
/** How long the same suggestion is not taken again after the owner turned it down. */
const DECLINED_MS = 30 * 86_400_000

/** After this many declined suggestions in a day a party may make none until one is a day old. */
export const MOST_DECLINED = 3
const DAY_MS = 86_400_000

/** What a routine says, whatever it is called inside eido. */
export type RoutineContent = Omit<GateRoutine, "id" | "on">

export type Suggested =
  /** `again` when the same one waited already. */
  | { ok: true; again: boolean }
  | { ok: false; why: "full" | "on" | "declined" | "tired" }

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

/** What a suggestion that named people by their stand-ins is kept with (ADR 0025). */
export type ByStandIn = {
  wording?: string
  addresses: readonly string[]
  filledIn: readonly KnownPerson[]
}

/**
 * What makes a suggestion the same one: when it runs, what it does and when it ends, however it is
 * called. One that named somebody by a stand-in is never the same as one with the person written
 * out, or an answer would confirm a guess of who it is (ADR 0025).
 */
const contentHash = (
  party: string,
  { when, steps, ends }: RoutineContent,
  wording: string | undefined
): string =>
  payloadHash({
    party,
    when,
    steps,
    ends: ends ?? null,
    ...(wording === undefined ? {} : { wording }),
  })

/** Whether the owner turned down so many of a party's suggestions that it should leave them alone. */
const declinedOften = (db: DatabaseSync, party: string, now: number): boolean =>
  Number(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM routine_suggestions WHERE party = ? AND answer = 'declined' AND answered_at > ? AND answered_at <= ?"
      )
      .get(
        party,
        new Date(now - DAY_MS).toISOString(),
        new Date(now).toISOString()
      )?.["n"]
  ) >= MOST_DECLINED

/** How many of a party's suggestions the owner has not answered. */
const waitingOf = (db: DatabaseSync, party: string): number =>
  Number(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM routine_suggestions WHERE party = ? AND answer IS NULL"
      )
      .get(party)?.["n"]
  )

/**
 * Checks what an assistant wrote as strictly as what the owner saves, and answers with the content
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

/** Keeps a suggestion for the owner, once. `inForce` holds the ids of the routines they have. */
export function suggest(
  db: DatabaseSync,
  party: string,
  content: RoutineContent,
  now: number,
  inForce: ReadonlySet<string>,
  byStandIn?: ByStandIn
): Suggested {
  const hash = contentHash(party, content, byStandIn?.wording)
  return atomically(db, () => {
    const same = db
      .prepare(
        "SELECT id, answer, answered_at FROM routine_suggestions WHERE content_hash = ? ORDER BY rowid DESC LIMIT 1"
      )
      .get(hash)
    if (same !== undefined && same["answer"] === null)
      return { ok: true, again: true }
    if (same?.["answer"] === "on" && inForce.has(String(same["id"])))
      return { ok: false, why: "on" }
    if (
      same?.["answer"] === "declined" &&
      Date.parse(String(same["answered_at"])) > now - DECLINED_MS
    )
      return { ok: false, why: "declined" }
    if (declinedOften(db, party, now)) return { ok: false, why: "tired" }
    if (waitingOf(db, party) >= MOST_SUGGESTED)
      return { ok: false, why: "full" }
    const id = randomUUID()
    const routine: GateRoutine = { id, on: true, ...content }
    db.prepare(
      "INSERT INTO routine_suggestions (id, party, content_hash, payload_json, at, by_stand_in, filled_in) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      id,
      party,
      hash,
      canonicalize(routine),
      new Date(now).toISOString(),
      byStandIn === undefined ? null : JSON.stringify(byStandIn.addresses),
      byStandIn === undefined ? null : JSON.stringify(byStandIn.filledIn)
    )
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
      "SELECT id, party, payload_json, at, filled_in FROM routine_suggestions WHERE answer IS NULL ORDER BY rowid LIMIT ?"
    )
    .all(MOST_SHOWN)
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
              ...(typeof row["filled_in"] !== "string"
                ? {}
                : {
                    filledIn: filledInNote(
                      String(row["party"]),
                      filledInPeople(row["filled_in"])
                    ),
                  }),
            },
          ]
        : []
    })
}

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

/**
 * The addresses of a routine that whoever suggested it named only by a stand-in. It holds for what
 * the routine sends after the owner turned it on.
 */
export function standInRecipients(
  db: DatabaseSync,
  routineId: string
): ReadonlySet<string> {
  const stored = db
    .prepare("SELECT by_stand_in FROM routine_suggestions WHERE id = ?")
    .get(routineId)?.["by_stand_in"]
  if (typeof stored !== "string") return new Set()
  const list: unknown = JSON.parse(stored)
  if (!Array.isArray(list) || !list.every((one) => typeof one === "string"))
    throw new Error("the stand-ins of a routine are not as eido stored them")
  return new Set(list)
}
