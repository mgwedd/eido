import type { DatabaseSync } from "node:sqlite"
import { areaThing, decide, KIND_ACCESS, validateIntent } from "@eido/schemas"
import type {
  AccessAct,
  GateAccessLine,
  GateAccessRules,
  GateAccessSuggestion,
  Intent,
} from "@eido/schemas"
import { payloadHash } from "../canonical"
import { isRemoteIntent } from "../intents"
import { groupsOf } from "./groups"

// What eido suggests from how the owner answered (ADR 0023): ask less where they read and approved
// every time, and stop where they turned it down every time. It counts answers and names no
// content, and a suggestion does nothing by itself: relaxing one is a change the owner signs.

const DAY_MS = 86_400_000
export const SUGGEST_WINDOW_MS = 30 * DAY_MS
export const RELAX_AFTER = 8
export const TIGHTEN_AFTER = 4
/** An approval faster than this after the card was opened was a reflex, so it says nothing. */
export const REFLEX_MS = 3_000
const MOST_SUGGESTIONS = 10

type Answer = "read" | "reflex" | "rejected" | "changed"

/** Who a change goes to, for the people and companies it touches. */
function recipients(intent: Intent): string[] {
  const { args } = intent
  return ["to", "cc", "bcc", "guests"].flatMap((field) => {
    const value: unknown = Object.entries(args).find(
      ([name]) => name === field
    )?.[1]
    return [value]
      .flat()
      .filter((entry): entry is string => typeof entry === "string")
  })
}

/** How the owner answered every change that waited for them since `from`. */
function answered(db: DatabaseSync, from: number) {
  return db
    .prepare(
      `SELECT i.id, i.kind, i.payload_json, i.origin, i.injection_reasons_json, e.to_state, e.reason, a.ts,
         (SELECT MIN(n.issued_at) FROM approval_nonces n WHERE n.intent_id = i.id AND n.nonce <>
           (SELECT f.nonce FROM approval_nonces f WHERE f.intent_id = i.id ORDER BY f.rowid LIMIT 1)) AS opened_at
       FROM intent_events e JOIN intents i ON i.id = e.intent_id JOIN audit_log a ON a.seq = e.audit_seq
       WHERE a.actor = 'approver' AND e.from_state = 'pending' AND e.to_state IN ('approved', 'rejected')
         AND i.tier = 'approval' AND a.ts > ?
       ORDER BY e.audit_seq`
    )
    .all(new Date(from).toISOString())
}

function answerOf(row: Record<string, unknown>): Answer {
  if (row["to_state"] === "rejected")
    return row["reason"] === "edited" ? "changed" : "rejected"
  const opened = row["opened_at"]
  return typeof opened === "string" &&
    Date.parse(String(row["ts"])) - Date.parse(opened) >= REFLEX_MS
    ? "read"
    : "reflex"
}

type Tally = {
  party: string
  kind: Intent["kind"]
  thing: string
  act: AccessAct
  answers: Record<Answer, number>
}

const suggestionId = (
  tally: Pick<Tally, "party" | "kind" | "thing">,
  suggests: GateAccessSuggestion["suggests"]
) =>
  payloadHash({
    party: tally.party,
    kind: tally.kind,
    thing: tally.thing,
    suggests,
  })

function declined(db: DatabaseSync, id: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM access_suggestions_declined WHERE id = ?")
      .get(id) !== undefined
  )
}

/** The owner's line with a new `act`, or a new line that says only that. */
function lineWith(
  layers: readonly GateAccessRules[],
  tally: Tally,
  act: AccessAct
): GateAccessLine {
  const drawn = layers
    .at(-1)
    ?.lines.find(
      (line) => line.party === tally.party && line.thing === tally.thing
    )
  return { ...(drawn ?? { party: tally.party, thing: tally.thing }), act }
}

/** At most ten, the ones resting on the most answers first. */
export function accessSuggestions(
  db: DatabaseSync,
  layers: readonly GateAccessRules[],
  now: number
): GateAccessSuggestion[] {
  const tallies = new Map<string, Tally>()
  for (const row of answered(db, now - SUGGEST_WINDOW_MS)) {
    const checked = validateIntent(JSON.parse(String(row["payload_json"])))
    if (!checked.ok) continue
    const { kind } = checked.value
    // A question about a document, not a change someone wants to make.
    if (kind === "confirm.field") continue
    const answer = answerOf(row)
    // These wait whatever the rules say, so approving them says nothing about the rules.
    if (
      answer !== "rejected" &&
      answer !== "changed" &&
      (row["origin"] === "proactive" || row["injection_reasons_json"] !== null)
    )
      continue
    const { area } = KIND_ACCESS[kind]
    const party = isRemoteIntent(db, String(row["id"])) ? "claude" : "eido"
    const { act, actFrom } = decide(
      layers,
      {
        area,
        groups: groupsOf(layers, { addresses: recipients(checked.value) }),
      },
      party
    )
    const thing = actFrom === "dial" ? areaThing(area) : actFrom
    const key = JSON.stringify([party, kind, thing])
    const tally = tallies.get(key) ?? {
      party,
      kind,
      thing,
      act,
      answers: { read: 0, reflex: 0, rejected: 0, changed: 0 },
    }
    tally.answers[answer]++
    tallies.set(key, tally)
  }
  const all = [...tallies.values()]
  return all
    .flatMap((tally): GateAccessSuggestion[] => {
      const { kind, act, party, thing } = tally
      // A line covers every kind in its area, so an answer to one speaks for the others too.
      const beside = all.filter(
        (other) => other.party === party && other.thing === thing
      )
      const none = (...kinds: Answer[]) =>
        beside.every((other) => kinds.every((one) => other.answers[one] === 0))
      const access = KIND_ACCESS[kind]
      const suggest = (
        suggests: GateAccessSuggestion["suggests"],
        answers: number,
        to: AccessAct
      ): GateAccessSuggestion[] => {
        const id = suggestionId(tally, suggests)
        return declined(db, id)
          ? []
          : [{ id, suggests, kind, answers, line: lineWith(layers, tally, to) }]
      }
      if (
        tally.answers.read >= RELAX_AFTER &&
        none("rejected", "changed") &&
        act === 1 &&
        // Only what runs then, can be taken back, and tells nobody else.
        access.confirm === "tap" &&
        access.unasked[party] === "runs"
      )
        return suggest("relax", tally.answers.read, 2)
      if (
        tally.answers.rejected >= TIGHTEN_AFTER &&
        none("read", "reflex", "changed") &&
        act !== 0
      )
        return suggest("tighten", tally.answers.rejected, act === 2 ? 1 : 0)
      return []
    })
    .sort((a, b) => b.answers - a.answers)
    .slice(0, MOST_SUGGESTIONS)
}

/** Records that the owner does not want a suggestion. False when it is not one eido offers now. */
export function declineSuggestion(
  db: DatabaseSync,
  layers: readonly GateAccessRules[],
  id: string,
  now: number
): boolean {
  if (!accessSuggestions(db, layers, now).some((offer) => offer.id === id))
    return false
  db.prepare(
    "INSERT OR IGNORE INTO access_suggestions_declined (id, declined_at) VALUES (?, ?)"
  ).run(id, new Date(now).toISOString())
  return true
}
