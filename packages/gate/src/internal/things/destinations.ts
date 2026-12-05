import type { Intent } from "@eido/schemas"

/**
 * The one destination each Things intent kind may name. Things runs as AppleScript in the owner's
 * session (through the session bridge), not over HTTPS, so the URL is a fixed label for the script
 * call, not an address; the part after `things:` is the connector operation that kind is pinned to.
 */
export const THINGS_DESTINATIONS = {
  "things.add_todo": "things:add_todo",
  "things.update_todo": "things:update_todo",
  "things.schedule_todo": "things:schedule_todo",
  "things.complete_todo": "things:complete_todo",
  "things.cancel_todo": "things:cancel_todo",
  "things.add_project": "things:add_project",
} as const satisfies Partial<Record<Intent["kind"], string>>

/** The Things destination for `kind`, or undefined when Things does not run that kind. */
export function thingsDestination(kind: Intent["kind"]): string | undefined {
  return Object.entries(THINGS_DESTINATIONS).find(
    ([name]) => name === kind
  )?.[1]
}
