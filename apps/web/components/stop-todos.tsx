"use client"

import Link from "next/link"
import * as React from "react"

import {
  noticeOf,
  SaveNotice,
  type BarNotice,
} from "@/components/access/access-bar"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { InfoTip } from "@/components/info-tip"
import {
  ruleHref,
  SEE_RULE,
  stopTodoChanges,
  type Stopped,
} from "@/lib/access/stop"
import { partyName } from "@/lib/activity-runs"

/**
 * "Stop", beside a run that changed to-dos without asking: from then on that party changes none.
 * It only takes away, so one tap does it.
 */
export function StopTodos({ party }: { party: string }) {
  const [busy, setBusy] = React.useState(false)
  const [done, setDone] = React.useState(false)
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  const name = partyName(party)

  function settle(outcome: Stopped) {
    setBusy(false)
    if (outcome.status === "saved" || outcome.status === "already") {
      setDone(true)
      return setNotice({
        role: "status",
        text: `${name} can’t change to-dos now.`,
      })
    }
    setNotice(
      outcome.status === "unread"
        ? { role: "alert", text: "No answer from your Mac. Nothing changed." }
        : noticeOf(outcome, settle)
    )
  }

  async function stop() {
    setBusy(true)
    setNotice(null)
    settle(await stopTodoChanges(party))
  }

  return (
    <span className="flex flex-wrap items-center gap-x-2">
      {done ? null : (
        <>
          <ConfirmButton
            strength="tap"
            action="Stop"
            variant="ghost"
            size="sm"
            className="min-h-11"
            aria-label={busy ? undefined : `Stop ${name} changing to-dos`}
            busy={busy}
            onConfirm={stop}
          />
          <InfoTip label="About Stop">
            {`${name} makes no more changes to your to-dos. It still reads what it reads now.`}
          </InfoTip>
        </>
      )}
      <SaveNotice notice={notice} />
      {done ? (
        <Link
          href={ruleHref("todos", party)}
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-2"
        >
          {SEE_RULE}
        </Link>
      ) : null}
    </span>
  )
}
