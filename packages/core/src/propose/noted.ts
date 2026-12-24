import { randomUUID } from "node:crypto"
import { GateUnconfirmedError } from "@eido/gate"
import type { IntentClient, ProposeResult } from "@eido/gate"

type Gate = Pick<IntentClient, "propose">

/** Where a caller keeps the id of the one intent it may have in the gate. */
export interface Note {
  store: (intentId: string) => Promise<void>
  forget: (intentId: string) => Promise<void>
}

/**
 * `gate`, with each intent's id picked and stored before the intent is proposed. When the answer is
 * lost the id stays, so the next call can ask the gate about it and propose no second one. An intent
 * the gate refused or never got is forgotten.
 */
export function notedGate(gate: Gate, note: Note): Gate {
  return {
    propose: async (proposal) => {
      const id = randomUUID()
      await note.store(id)
      let stored: ProposeResult
      try {
        stored = await gate.propose({ ...proposal, id })
      } catch (error) {
        if (!(error instanceof GateUnconfirmedError)) await note.forget(id)
        throw error
      }
      if (stored.state === "rejected") await note.forget(id)
      else if (stored.id !== id) await note.store(stored.id)
      return stored
    },
  }
}
