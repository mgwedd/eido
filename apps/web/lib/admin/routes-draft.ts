import type { GateInferenceRoutes } from "@eido/schemas"
import type { DraftBucket } from "@/lib/admin/inference"

// The routing list as edited but not signed. The card can close or change size at any moment, so
// the edits wait here, in this page's memory only, until they are signed or discarded.

let held: { saved: string; draft: readonly DraftBucket[] } | null = null

/** Keeps the edits to `saved`, or drops them with null. */
export function holdRoutesDraft(
  saved: GateInferenceRoutes,
  draft: readonly DraftBucket[] | null
): void {
  held = draft === null ? null : { saved: JSON.stringify(saved), draft }
}

/** The edits made to exactly this list; edits to a list that has changed since do not apply. */
export function heldRoutesDraft(
  saved: GateInferenceRoutes
): readonly DraftBucket[] | null {
  return held?.saved === JSON.stringify(saved) ? held.draft : null
}
