import type { AppleTargetsRequest } from "../connectors/apple/targets"
import { loadAppleTargets } from "../connectors/apple/targets"
import type { CoreApiAppleTargets } from "@eido/schemas"

/** GET /apple/targets (#991): the calendars and reminder lists the edit form's pickers offer. */
export const APPLE_TARGETS_PATH = "/apple/targets"

/** The Helper read client and the calendars the owner exposed (`EIDO_APPLE_CALENDARS`). */
export type AppleTargetsDeps = Pick<AppleTargetsRequest, "client" | "selection">

/**
 * The same writable calendars and lists the proposal path offers the model, so a picker never
 * shows one the gate would refuse. A list the Helper cannot be asked for is empty, not an error.
 */
export async function appleTargetsRoute(
  deps: AppleTargetsDeps
): Promise<CoreApiAppleTargets> {
  const { calendars, reminderLists } = await loadAppleTargets({
    ...deps,
    want: { calendars: true, reminderLists: true },
  })
  return { calendars, reminderLists }
}
