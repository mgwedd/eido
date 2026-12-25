import type { GateSettingsTools } from "@eido/schemas"
import { ARROW } from "@/lib/access/changes"

// What a proposed list does to the one in force, worked out on this device from the two lists. A
// signature covers the whole list, so every difference in what it does gets a line. What only moves
// about in the list is no difference.

/** "settings_read", "on, no approval → off". `ArrowText` draws it. */
export type SettingChange = { name: string; text: string }

type Limit = GateSettingsTools["tools"][number]

const APPROVAL_WORDS: Readonly<Record<Limit["approval"], string>> = {
  none: "no approval",
  "step-up": "needs a recent passkey",
  signed: "needs your passkey each time",
}

/**
 * No limit in the list leaves a tool as eido ships it, which only core knows. What a tool that is
 * off would ask for says something only beside another that is off.
 */
function limitWords(
  limit: Limit | undefined,
  other: Limit | undefined
): string {
  if (limit === undefined) return "as eido ships it"
  const word = limit.enabled ? "on" : "off"
  return limit.enabled || other?.enabled === false
    ? `${word}, ${APPROVAL_WORDS[limit.approval]}`
    : word
}

/** Each tool whose limit is not what it was. */
export function toolChanges(
  before: GateSettingsTools,
  after: GateSettingsTools
): SettingChange[] {
  const limitOf = ({ tools }: GateSettingsTools, name: string) =>
    tools.find((tool) => tool.name === name)
  const names = new Set(
    [...before.tools, ...after.tools].map((tool) => tool.name)
  )
  return [...names].flatMap((name) => {
    const was = limitOf(before, name)
    const is = limitOf(after, name)
    const from = limitWords(was, is)
    const to = limitWords(is, was)
    return from === to ? [] : { name, text: `${from}${ARROW}${to}` }
  })
}
