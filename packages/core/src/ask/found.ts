import type { DatabaseSync } from "node:sqlite"
import { isDateTime } from "@eido/schemas"
import type { AskFound } from "@eido/schemas"
import { fence, toMaterial } from "../inference/fence"
import type { PackMember } from "../context/pack-store"
import type { RankedHit } from "../index/search"
import { focusDoc } from "./pack"

/** How many of the best matches are shown before the answer. */
const FOUND_LIMIT = 5
/** The longest title the event carries (`ask-found.schema.json`). */
const TITLE_CHARS = 500

/**
 * What the search found, for the owner to see while the model writes: the best matches in rank
 * order. A citation shows a suspected injection's title beside its warning; this event has no
 * place for the warning, so such an item goes without its title.
 */
export function foundItems(
  db: DatabaseSync,
  hits: readonly RankedHit[]
): AskFound["items"] {
  return hits.slice(0, FOUND_LIMIT).map((hit) => {
    const title = hit.title?.slice(0, TITLE_CHARS) ?? ""
    const { occurredAt } = hit
    return {
      documentId: hit.sha256,
      source: hit.source,
      ...(title === "" || suspicion(db, hit.sha256).injectionSuspected
        ? {}
        : { title }),
      ...(occurredAt !== undefined && isDateTime(occurredAt)
        ? { occurredAt }
        : {}),
    }
  })
}

/** Whether the fence flags the document, as a citation says it. */
export function suspicion(
  db: DatabaseSync,
  sha256: string
): Pick<PackMember, "injectionSuspected" | "injectionReasons"> {
  const { title, body, from } = focusDoc(db, sha256)
  const { injectionSuspected, reasons } = fence(
    toMaterial(`${title}\n${body}`, {
      source: "document",
      ...(from === undefined ? {} : { from }),
    })
  )
  return { injectionSuspected, injectionReasons: [...reasons] }
}
