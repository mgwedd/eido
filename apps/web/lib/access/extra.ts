import {
  type AccessArea,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"
import { changesOf, levelAt, partsOf, placeOf } from "@/lib/access/draft"
import type { AccessPair } from "@/lib/access/draft"

// What the view of the access rules says beside the rules. Each part may be absent, and is read
// here and nowhere else.

/** How many changes of a party wait in an area. Undefined when the gate does not say. */
export const waitingIn = (
  view: Pick<GateAccessView, "waiting">,
  party: string,
  area: AccessArea
): number | undefined =>
  view.waiting
    ?.filter((one) => one.party === party && one.area === area)
    .reduce((sum, one) => sum + one.count, 0)

/** What stopped with the update, in words, or undefined when nothing did. */
export function stoppedWords({
  stopped = [],
}: Pick<GateAccessView, "stopped">): string | undefined {
  const parts = [
    stopped.includes("questions") ? "ask eido questions" : "",
    stopped.includes("replies") ? "see who is owed a reply" : "",
  ].filter((part) => part !== "")
  return parts.length === 0
    ? undefined
    : `Claude can’t ${parts.join(" or ")} until you let it.`
}

/**
 * The rules from before anything was closed, for a rule that was closed since: to be put in a draft
 * and signed. Undefined when this rule gave no more then than it does now.
 */
export function beforeClosing(
  { rules, signed }: Pick<GateAccessView, "rules" | "signed">,
  { thing, party }: AccessPair,
  area: AccessArea
): GateAccessRules | undefined {
  if (signed === undefined || partsOf(signed, thing) === undefined)
    return undefined
  const level = (of: GateAccessRules) =>
    levelAt(of, placeOf(of, thing, area), party)
  const [then, now] = [level(signed), level(rules)]
  if (then.see <= now.see && then.act <= now.act) return undefined
  const back = putBack(signed, rules)
  return changesOf(rules, back).length === 0 ? undefined : back
}

/** Earlier rules as a draft over the ones in force. What ended for good stays ended. */
export const putBack = (
  before: GateAccessRules,
  { linesOnly }: GateAccessRules
): GateAccessRules =>
  linesOnly === undefined ? before : { ...before, linesOnly }

/**
 * What the owner could switch off before there were rules, in words. No one can add to the list any
 * more: the gate only reads that old setting.
 */
export const TOOLS: Readonly<Record<string, string>> = {
  approvals_waiting: "seeing what waits for you",
  proposal_status: "seeing how a change ended",
  connector_health: "seeing which apps work",
  reply_tracking: "seeing who is owed a reply",
  ask_local: "asking eido questions",
  things_list: "seeing to-do lists",
  things_due: "seeing to-dos that are due",
  things_todo: "seeing one to-do",
  things_projects: "seeing projects",
  things_areas_tags: "seeing to-do areas and tags",
  reminders_list: "seeing reminders",
  calendar_busy: "seeing busy times",
  calendar_events: "seeing events",
  calendar_list: "seeing which calendars you have",
  propose_email: "writing email",
  propose_things_todo: "adding to-dos",
  propose_things_schedule: "scheduling to-dos",
  propose_things_complete: "completing to-dos",
  propose_things_update: "changing to-dos",
  propose_things_cancel: "cancelling to-dos",
  propose_things_project: "adding projects",
  propose_reminder: "adding reminders",
  propose_reminder_complete: "completing reminders",
  propose_calendar_event: "adding events",
  propose_calendar_event_update: "changing events",
  propose_routine: "suggesting routines",
}

export const toolWords = (name: string): string =>
  TOOLS[name] ?? name.replaceAll("_", " ")
