import { validateGateStandIns, type GateStandIns } from "@eido/schemas"
import { callGate } from "@/lib/admin/gate"
import { viewOf, type ViewLoad } from "@/lib/owner-settings"

// The people hidden from each reader outside the Mac, with what stands for them there (ADR 0025).
// Only the gate knows them, and it tells only the owner. Finding and starting over answer alike.

/** One person as one reader knows them. */
export type HiddenPerson = GateStandIns["people"][number]

/** `older`: the gate has no such list, because it is from before the stand-ins. */
export type StandInsLoad = ViewLoad<GateStandIns> | { status: "older" }

/** Whom `find` names, by a stand-in or by part of a name or an address; the newest when empty. */
export async function findStandIns(
  find: string,
  signal: AbortSignal
): Promise<StandInsLoad> {
  const outcome = await callGate("/stand-ins/find", validateGateStandIns, {
    method: "POST",
    body: find === "" ? {} : { find },
    signal,
  })
  if (outcome.kind === "refused" && outcome.status === 404)
    return { status: "older" }
  return viewOf(outcome)
}

/** Gives every reader new stand-ins, so that each one they have is refused. */
export const startOver = async (): Promise<ViewLoad<GateStandIns>> =>
  viewOf(
    await callGate("/stand-ins/reset", validateGateStandIns, { method: "POST" })
  )
