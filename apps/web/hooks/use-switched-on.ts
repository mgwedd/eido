"use client"

import * as React from "react"

import type {
  GateAccessRules,
  GateAccessValue,
  GateAccessView,
} from "@eido/schemas"
import { useAsked } from "@/hooks/use-asked"
import { toolWords } from "@/lib/access/extra"
import type { SwitchedOn } from "@/lib/access/api"

/** Asks which tools the owner had switched off a signature over these rules switches on again. */
export type AskSwitchedOn = (value: GateAccessValue) => Promise<SwitchedOn>

/** What a signature switches on again. While it is not `known`, nothing is signed. */
export type SwitchesOn =
  /** `any`: the rules could not be checked, so nobody can say which were off. */
  | { state: "known"; tools: readonly string[] | "any" }
  | { state: "asking" }
  | { state: "expired" }
  | { state: "failed"; retry: () => void }

const NONE: SwitchesOn = { state: "known", tools: [] }
const ANY: SwitchesOn = { state: "known", tools: "any" }

/**
 * What signing exactly these rules switches on again, in words. Only an owner who had switched
 * something off and has signed no rules yet is told, and only the gate can say it, since the
 * function that offers the tools does. `rules` is undefined where nothing would be signed.
 */
export function useSwitchedOn(
  rules: GateAccessRules | undefined,
  { hash, off, verified }: Pick<GateAccessView, "hash" | "off" | "verified">,
  ask: AskSwitchedOn
): SwitchesOn {
  const [attempt, setAttempt] = React.useState(0)
  const asks = rules !== undefined && off !== undefined
  const told = useAsked(asks ? rules : undefined, hash, ask, attempt)
  if (rules !== undefined && !verified) return ANY
  if (!asks) return NONE
  if (told === undefined) return { state: "asking" }
  switch (told.answer.status) {
    case "ready":
      return { state: "known", tools: told.answer.tools.map(toolWords) }
    case "expired":
      return { state: "expired" }
    case "error":
      return { state: "failed", retry: () => setAttempt((n) => n + 1) }
  }
}
