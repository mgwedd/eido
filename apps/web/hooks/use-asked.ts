"use client"

import * as React from "react"

import type { GateAccessRules, GateAccessValue } from "@eido/schemas"

/** How long rules stay the same before the gate is asked about them. */
export const ASK_AFTER_MS = 300

/**
 * What the gate says of exactly these rules, asked once they stay the same for a moment. Undefined
 * until it has answered, and always for no rules. A newer `attempt` asks again.
 */
export function useAsked<T>(
  rules: GateAccessRules | undefined,
  replaces: string,
  ask: ((value: GateAccessValue) => Promise<T>) | undefined,
  attempt = 0
): { answer: T } | undefined {
  const [told, setTold] = React.useState<{
    rules: GateAccessRules
    replaces: string
    attempt: number
    answer: T
  }>()
  React.useEffect(() => {
    if (rules === undefined || ask === undefined) return
    let live = true
    const timer = setTimeout(() => {
      void ask({ rules, replaces }).then((answer) => {
        if (live) setTold({ rules, replaces, attempt, answer })
      })
    }, ASK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [rules, replaces, ask, attempt])
  return told !== undefined &&
    told.rules === rules &&
    told.replaces === replaces &&
    told.attempt === attempt
    ? told
    : undefined
}
