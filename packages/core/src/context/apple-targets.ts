import type { AppleTarget } from "../connectors/apple/targets"
import { fence, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"

// The Apple targets block of a proposal pack: the calendars and reminder lists a new event or
// reminder may go to, with the ids the intents carry (#948). Titles come from the owner's
// calendars, so they are untrusted: the block is fenced like the Events block.

/**
 * The Apple targets block as prompt parts: the calendars when `calendars` is given, the reminder
 * lists when `reminderLists` is given, inside the pack's data fence. Nothing to show renders nothing.
 */
export function renderAppleTargetsBlock(targets: {
  calendars?: readonly AppleTarget[]
  reminderLists?: readonly AppleTarget[]
}): PromptPart[] {
  const sections = [
    ...(targets.calendars === undefined || targets.calendars.length === 0
      ? []
      : [
          "## Apple calendars (calendarId for apple.event_create)",
          ...targets.calendars.map((c) => `- calendarId=${c.id} | ${c.title}`),
        ]),
    ...(targets.reminderLists === undefined ||
    targets.reminderLists.length === 0
      ? []
      : [
          "## Apple reminder lists (listId for apple.reminder_create)",
          ...targets.reminderLists.map((l) => `- listId=${l.id} | ${l.title}`),
        ]),
  ]
  if (sections.length === 0) return []
  return [
    "\n\nApple calendars and reminder lists you may name:\n",
    fence(toMaterial(sections.join("\n"), { source: "document" })),
  ]
}
