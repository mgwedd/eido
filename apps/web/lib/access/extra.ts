import {
  areaThing,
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
    stopped.includes("questions") ? "ask Eido questions" : "",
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

/** What the owner could switch off before there were rules, in words, with the area it is about. */
const TOOLS: Readonly<Record<string, { words: string; area?: AccessArea }>> = {
  approvals_waiting: { words: "what waits in the Queue" },
  proposal_status: { words: "how a change ended" },
  connector_health: { words: "which apps work" },
  reply_tracking: { words: "who is owed a reply", area: "email" },
  ask_local: { words: "questions to Eido" },
  look: { words: "looking things up" },
  things_list: { words: "to-do lists", area: "todos" },
  things_due: { words: "to-dos that are due", area: "todos" },
  things_todo: { words: "one to-do", area: "todos" },
  things_projects: { words: "projects", area: "todos" },
  things_areas_tags: { words: "tags", area: "todos" },
  reminders_list: { words: "reminders", area: "todos" },
  calendar_busy: { words: "busy times", area: "calendar" },
  calendar_events: { words: "events", area: "calendar" },
  calendar_list: { words: "calendars", area: "calendar" },
  propose_email: { words: "writing email", area: "email" },
  propose_things_todo: { words: "adding to-dos", area: "todos" },
  propose_things_schedule: { words: "scheduling to-dos", area: "todos" },
  propose_things_complete: { words: "completing to-dos", area: "todos" },
  propose_things_update: { words: "changing to-dos", area: "todos" },
  propose_things_cancel: { words: "cancelling to-dos", area: "todos" },
  propose_things_project: { words: "adding projects", area: "todos" },
  propose_reminder: { words: "adding reminders", area: "todos" },
  propose_reminder_complete: { words: "completing reminders", area: "todos" },
  propose_calendar_event: { words: "adding events", area: "calendar" },
  propose_calendar_event_update: { words: "changing events", area: "calendar" },
}

/**
 * What signing these rules switches on again beside what they open, since a signature ends what the
 * owner had switched off before. One whose area gives nothing stays off by that rule.
 */
export function offWords(
  { off = [] }: Pick<GateAccessView, "off">,
  rules: GateAccessRules
): string | undefined {
  const back = off.flatMap((name) => {
    const { words, area } = TOOLS[name] ?? { words: name.replaceAll("_", " ") }
    if (area === undefined) return [words]
    const level = levelAt(
      rules,
      placeOf(rules, areaThing(area), area),
      "claude"
    )
    const acts = name.startsWith("propose_")
    return (acts ? level.act : level.see) > 0 ? [words] : []
  })
  return back.length === 0
    ? undefined
    : `Also back on, though you had switched it off: ${back.join(", ")}.`
}
