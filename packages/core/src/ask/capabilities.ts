import { TOOL_AREAS, detectAreas } from "../context/tools"
import type { ToolArea } from "../context/tools"
import type { ConversationStore } from "../conversation/store"

/** One thing Ask can search or read, for capability answers and the router's examples. */
export type Capability = {
  area: ToolArea
  /** What Ask does with this area, in the owner's words. */
  summary: string
  /** A question the owner could ask about it. */
  example: string
}

/**
 * What Ask can search and read: the single source for capability answers. An area is the same
 * word `detectAreas` finds in a request, so a leaning counted from past questions names the entry
 * it orders. The array order is the default order, used with no history.
 */
const REGISTRY: Record<ToolArea, Omit<Capability, "area">> = {
  email: {
    summary: "search and read your mail",
    example: "What did the landlord write about the lease?",
  },
  calendar: {
    summary: "look up your calendar events and reminders",
    example: "What is on my calendar on Friday?",
  },
  files: {
    summary: "search and read your indexed files and documents",
    example: "Which folder holds my passport scan?",
  },
  things: {
    summary: "look up your Things to-dos",
    example: "Which to-dos are due this week?",
  },
}

/** How often the owner asked about each area since the reset. */
export type Leanings = Record<ToolArea, number>

/**
 * The owner's leanings: how many of their own stored questions since `resetAt` name each area.
 * Computed on demand from the stored turns; nothing is collected beside them. A question naming
 * two areas counts for both. Without `resetAt` the whole history counts.
 */
export function computeLeanings(
  store: Pick<ConversationStore, "userTurnsSince">,
  resetAt?: string
): Leanings {
  const counts: Leanings = { email: 0, calendar: 0, files: 0, things: 0 }
  for (const turn of store.userTurnsSince(resetAt)) {
    for (const area of detectAreas(turn.text)) counts[area] += 1
  }
  return counts
}

/**
 * The capability list, most-asked area first. Equal counts keep the default order, so with no
 * history the list is the fixed default.
 */
export function orderedCapabilities(leanings: Leanings): Capability[] {
  return TOOL_AREAS.map((area, index) => ({ area, index }))
    .sort((a, b) => leanings[b.area] - leanings[a.area] || a.index - b.index)
    .map(({ area }) => ({ area, ...REGISTRY[area] }))
}
