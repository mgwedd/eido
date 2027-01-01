import { GateUnconfirmedError } from "@eido/gate"
import type { IntentClient } from "@eido/gate"

type Gate = Pick<IntentClient, "propose">

/**
 * Runs `work` against `gate`. Once the gate has taken one of its proposals, a failure of what comes
 * after rejects as GateUnconfirmedError: a caller told that nothing happened would ask again, and
 * the change would be made twice.
 */
export async function unconfirmedOnceTaken<T>(
  gate: Gate,
  work: (gate: Gate) => Promise<T>
): Promise<T> {
  let taken = false
  try {
    return await work({
      propose: async (proposal) => {
        const stored = await gate.propose(proposal)
        if (stored.state !== "rejected") taken = true
        return stored
      },
    })
  } catch (error) {
    throw taken
      ? new GateUnconfirmedError("the request failed after a proposal", {
          cause: error,
        })
      : error
  }
}
