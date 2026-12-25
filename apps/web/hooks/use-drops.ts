"use client"

import type { GateAccessRules, GateAccessValue } from "@eido/schemas"
import { useAsked } from "@/hooks/use-asked"

/** Asks how many waiting changes a closing would let go of. */
export type CountDrops = (value: GateAccessValue) => Promise<number | undefined>

/**
 * How many waiting changes these rules would let go of, once the gate has said so for exactly
 * these. Undefined until then, and always for no rules.
 */
export const useDrops = (
  rules: GateAccessRules | undefined,
  replaces: string,
  count: CountDrops | undefined
): number | undefined => useAsked(rules, replaces, count)?.answer
