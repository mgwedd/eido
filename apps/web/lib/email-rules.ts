import type { GateAssistantEmailRules } from "@eido/schemas"

// The owner's rules for which emails Claude proposed may go without the passkey (ADR 0019), as
// the Claude access page edits them: numbers and lists are the text in their fields until they
// are signed. The gate checks the rules again and has the last word.

export type BusinessRule = GateAssistantEmailRules["business"]

/** The rules as typed: `allow` and `ask` hold one entry per line. */
export type EmailRulesDraft = {
  business: BusinessRule
  holdSensitive: boolean
  perDay: string
  allow: string
  ask: string
}

export const BUSINESS_LABELS: Readonly<Record<BusinessRule, string>> = {
  known_address: "Send if I've approved a new email to that address before",
  any: "Send to any address at a business I've confirmed",
  ask: "Always ask",
}

/** In the order the page offers them. */
export const BUSINESS_RULES = [
  "known_address",
  "any",
  "ask",
] as const satisfies readonly BusinessRule[]

export const LIST_LABELS = { allow: "Always OK", ask: "Always ask" } as const

export const PER_DAY_MAX = 50
/** The gate stores no longer list. */
const LIST_MAX = 100

export function emailRulesDraft(
  rules: GateAssistantEmailRules
): EmailRulesDraft {
  return {
    business: rules.business,
    holdSensitive: rules.holdSensitive,
    perDay: String(rules.perDay),
    allow: rules.allow.join("\n"),
    ask: rules.ask.join("\n"),
  }
}

/** Each entry once, trimmed and in lower case, in the order typed. */
function entriesOf(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\n,;]/)
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry !== "")
    ),
  ]
}

/** The rules to sign. Ask `emailRulesProblem` first: a daily number it refuses is not a number here. */
export function emailRulesFromDraft(
  draft: EmailRulesDraft
): GateAssistantEmailRules {
  return {
    business: draft.business,
    holdSensitive: draft.holdSensitive,
    perDay: /^\d+$/.test(draft.perDay.trim()) ? Number(draft.perDay) : -1,
    allow: entriesOf(draft.allow),
    ask: entriesOf(draft.ask),
  }
}

const ENTRY = /^(?:[^\s@]+@)?(?:[a-z0-9-]+\.)+[a-z0-9-]+$/

/** What stops the rules from being signed, naming the entry, which the gate's answer does not. */
export function emailRulesProblem(
  rules: GateAssistantEmailRules
): string | undefined {
  if (rules.perDay < 0 || rules.perDay > PER_DAY_MAX)
    return `Most emails a day needs a whole number from 0 to ${String(PER_DAY_MAX)}.`
  for (const list of ["allow", "ask"] as const) {
    const label = LIST_LABELS[list]
    const odd = rules[list].find(
      (entry) => entry.length > 254 || !ENTRY.test(entry)
    )
    if (odd !== undefined)
      return `${label}: "${odd}" is not an email address or a domain.`
    if (rules[list].length > LIST_MAX)
      return `${label} takes at most ${String(LIST_MAX)} entries.`
  }
  return undefined
}

/**
 * The gate's refusal of a table in the page's words: without its prefix, and with the lists under
 * the names the page gives them.
 */
export function accessRefusal(message: string): string {
  const text = message
    .replace(/^invalid assistant access: /, "")
    .replace(
      /^(allow|ask) /,
      (_, list: "allow" | "ask") => `${LIST_LABELS[list]} `
    )
  const sentence = text.charAt(0).toUpperCase() + text.slice(1)
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`
}
