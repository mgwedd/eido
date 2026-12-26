import type { DatabaseSync } from "node:sqlite"
import { validateGateStandInsRequest } from "@eido/schemas"
import type { GateStandIns } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { invalid, jsonBody } from "../phone/shared"
import type { StandIns } from "./store"

// The owner's side of the stand-ins (ADR 0025), on the phone listener only: who is hidden behind
// each, and starting over. No assistant tool and no data-plane route reaches them, because their
// answers say who is who. Nobody of the table is ever logged, and the audit row names nobody.

type StandInsState = {
  db: DatabaseSync
  standIns?: StandIns
}

/** Runs a route over the table; without one, or when it fails, a 503 with nothing of the cause. */
async function withTable(
  state: StandInsState,
  run: (table: StandIns) => Promise<GateStandIns>
): Promise<Reply> {
  try {
    if (state.standIns !== undefined)
      return { status: 200, body: await run(state.standIns) }
  } catch {
    // Answered below, as a table that is not there is.
  }
  return apiError(503, "unavailable", "the hidden people can't be read now")
}

/** `POST /stand-ins/find`: the hidden people with their stand-ins, newest first, or a search. */
export async function findStandInsRoute(
  request: GateRequest,
  state: StandInsState
): Promise<Reply> {
  const json = await jsonBody(request)
  if (!json.ok) return json.reply
  const checked = validateGateStandInsRequest(json.value)
  if (!checked.ok) return invalid("a search", checked.errors)
  return withTable(state, (table) => table.list(checked.value.find))
}

/**
 * `POST /stand-ins/reset`: every stand-in given out so far stops working. It gives nobody anything,
 * so the session is enough.
 */
export function resetStandInsRoute(state: StandInsState): Promise<Reply> {
  return withTable(state, (table) => {
    // The row is written before what it says holds, so there is no starting over without one.
    table.reset(() => {
      append(state.db, {
        actor: "approver",
        action: "stand_ins.reset",
        target: "stand-ins",
        detailHash: payloadHash({}),
      })
    })
    // It has happened, whatever comes of the list.
    return table
      .list()
      .catch(() => ({ readable: false, people: [], more: false }))
  })
}
