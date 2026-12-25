"use client"

import * as React from "react"

import {
  areaThing,
  type AccessConfirm,
  type GateAccessValue,
  type GateAccessView,
} from "@eido/schemas"
import {
  noticeOf,
  SaveNotice,
  type BarNotice,
} from "@/components/access/access-bar"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import type { AccessSave } from "@/lib/access/api"
import { levelAt, placeOf } from "@/lib/access/draft"
import { kindAction } from "@/lib/today"

const SAID = {
  2: "Claude still does these without asking, as you set before",
  1: "Claude can still ask to do these, as you set before",
} as const

/**
 * To-do changes that still do as an earlier setting said, though the to-do rule says less. On the
 * screen and never in a tooltip: without it the rule would read as if it were the whole answer.
 */
export function AccessCarried({
  view,
  ends,
  onSave,
  onEnded,
  onStale,
}: {
  view: GateAccessView
  /** What else puts an end to it, from where this is shown. */
  ends: string
  onSave: (
    value: GateAccessValue,
    strength: AccessConfirm
  ) => Promise<AccessSave>
  /** It ended: these rules are in force. */
  onEnded: (view: GateAccessView) => void
  /** The rules had changed somewhere else, so nothing ended. */
  onStale: (view: GateAccessView) => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  const { rules, hash, carried = [] } = view
  if (carried.length === 0) return null
  const todos = areaThing("todos")
  const asks = levelAt(rules, placeOf(rules, todos, "todos"), "claude").act > 0

  /** Sends the rules in force and never a draft, so this one tap can open nothing. */
  async function end() {
    setBusy(true)
    setNotice(null)
    settle(
      await onSave(
        { rules: { ...rules, linesOnly: true }, replaces: hash },
        "tap"
      )
    )
  }

  function settle(outcome: AccessSave) {
    setBusy(false)
    if (outcome.status === "saved") return onEnded(outcome.view)
    if (outcome.status === "stale") onStale(outcome.view)
    setNotice(noticeOf(outcome, settle))
  }

  return (
    <div className="flex flex-col gap-1 text-sm">
      {([2, 1] as const).map((act) => {
        const kinds = carried.filter((one) => one.act === act)
        return kinds.length === 0 ? null : (
          <p key={act}>
            {SAID[act]}:{" "}
            {kinds.map(({ kind }) => kindAction(kind).toLowerCase()).join(", ")}
            .
          </p>
        )
      })}
      <p className="text-muted-foreground">{ends}</p>
      <SaveNotice notice={notice} />
      <ConfirmButton
        strength="tap"
        action={asks ? "Ask me every time" : "Stop these"}
        variant="outline"
        className="my-1 min-h-11 self-start"
        busy={busy}
        onConfirm={end}
      />
    </div>
  )
}
