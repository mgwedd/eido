"use client"

import * as React from "react"

import type { GateAccessRules, GateAccessValue } from "@eido/schemas"

/** Asks how many waiting changes a closing would let go of. */
export type CountDrops = (value: GateAccessValue) => Promise<number | undefined>

/** How long rules stay the same before the gate is asked about them. */
const ASK_AFTER_MS = 300

/**
 * How many waiting changes these rules would let go of, once the gate has said so for exactly
 * these. Undefined until then, and always for no rules.
 */
export function useDrops(
  rules: GateAccessRules | undefined,
  replaces: string,
  count: CountDrops | undefined
): number | undefined {
  const [answer, setAnswer] = React.useState<{
    rules: GateAccessRules
    drops: number | undefined
  }>()
  React.useEffect(() => {
    if (rules === undefined || count === undefined) return
    let live = true
    const timer = setTimeout(() => {
      void count({ rules, replaces }).then((drops) => {
        if (live) setAnswer({ rules, drops })
      })
    }, ASK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [rules, replaces, count])
  return answer !== undefined && answer.rules === rules
    ? answer.drops
    : undefined
}
