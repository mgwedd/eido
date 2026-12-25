import type { GateInferenceRoutes } from "@eido/schemas"
import type { DraftBucket } from "@/lib/admin/inference"
import { thingOf } from "@/lib/things"
import { holdUnsaved } from "@/lib/unsaved-work"

// The routing list as edited but not signed. The card can close or change size at any moment, so
// the edits wait here, in this page's memory only, until they are signed or discarded. A reload or a
// sign-out would lose them, so those ask first.

let held: {
  saved: string
  draft: readonly DraftBucket[]
  release: () => void
} | null = null

/** Keeps the edits to `saved`, or drops them with null. */
export function holdRoutesDraft(
  saved: GateInferenceRoutes,
  draft: readonly DraftBucket[] | null
): void {
  held?.release()
  held =
    draft === null
      ? null
      : {
          saved: JSON.stringify(saved),
          draft,
          release: holdUnsaved([thingOf("model").title]),
        }
}

/** The edits made to exactly this list; edits to a list that has changed since do not apply. */
export function heldRoutesDraft(
  saved: GateInferenceRoutes
): readonly DraftBucket[] | null {
  return held?.saved === JSON.stringify(saved) ? held.draft : null
}
