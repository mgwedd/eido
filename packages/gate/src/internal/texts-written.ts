import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { textKey } from "@eido/schemas"
import type { GateAccessRules } from "@eido/schemas"
import { readings } from "./assistant/shown"
import type { WorkAccess } from "./assistant/work"
import { textWrites } from "./party-writes"

// The texts that a remote agent wrote, for core to hide (ADR 0025). An agent from which people are
// hidden may write a name in one as a guess, and read the conversation later. The name would be
// hidden there only if it is right. So all of such a text is hidden, whatever is in it.

/** What the poll's schema takes: the newest. */
const MOST_TEXTS = 2000

export function textsWritten(
  db: DatabaseSync,
  layers: readonly GateAccessRules[]
): NonNullable<WorkAccess["written"]> {
  const hides = new Map<string, boolean>()
  const hidesFrom = (party: string): boolean => {
    const known =
      hides.get(party) ??
      readings({ party, access: () => ({ layers }) }, "texts").some(
        ({ hide }) => hide.includes("people")
      )
    hides.set(party, known)
    return known
  }
  return textWrites(db)
    .filter(({ party }) => hidesFrom(party))
    .flatMap(({ conversation, text, since }) => {
      const key = textKey(conversation, text)
      return key === undefined
        ? []
        : [
            {
              key: createHash("sha256").update(key, "utf8").digest("hex"),
              at: since,
            },
          ]
    })
    .slice(-MOST_TEXTS)
}
