"use client"

import * as React from "react"
import Link from "next/link"

import type { PasswordNotice, PasswordNoticeAnswer } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Dot, ThingRow } from "@/components/things/marks"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { answerPasswordNotice, loadPasswordNotice } from "@/lib/access/api"
import { itemTitle } from "@/lib/passwords"
import { thingHref } from "@/lib/things"

type Answer = PasswordNoticeAnswer["answer"]

type AnswerProps = {
  /** The last answer was not saved. */
  failed: boolean
  busy: boolean
  onAnswer: (answer: Answer) => void
}

/**
 * One calm reminder that a password someone wrote down is safer in a password manager. It names
 * the items and never the password. Nothing shows when there is none, or once it is turned off.
 */
export function PasswordNoticeSection({
  notice,
  failed,
  busy,
  onAnswer,
}: AnswerProps & { notice: PasswordNotice }) {
  const id = React.useId()
  if (notice.off || notice.count === 0) return null
  const hidden = notice.count - notice.items.length
  return (
    <section aria-labelledby={id} className="flex flex-col">
      <ThingRow
        mark={<Dot mark="waits" />}
        title={
          <h3 id={id}>
            {notice.count === 1
              ? "A password is written down in one item"
              : `A password is written down in ${String(notice.count)} items`}
          </h3>
        }
        detail="A password manager is a safer place for it."
      />
      <ul className="flex flex-wrap gap-x-4 text-sm">
        {notice.items.map((item) => (
          <li key={item.documentId} className="min-w-0">
            <Link
              href={thingHref("passwords", { id: item.documentId })}
              className="flex min-h-11 items-center underline underline-offset-4"
            >
              <span className="truncate">{itemTitle(item)}</span>
            </Link>
          </li>
        ))}
        {hidden > 0 ? (
          <li className="flex min-h-11 items-center text-muted-foreground">{`and ${String(hidden)} more`}</li>
        ) : null}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={() => onAnswer("seen")}
        >
          Got it
        </Button>
        <Button
          variant="ghost"
          className="min-h-11"
          disabled={busy}
          onClick={() => onAnswer("off")}
        >
          Don’t remind me
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          That was not saved. Try again.
        </p>
      ) : null}
    </section>
  )
}

/**
 * Reads the notice from core and sends the owner's answer. Null until it is known; `unread` once it
 * could not be read.
 */
export function usePasswordNotice() {
  const [notice, setNotice] = React.useState<PasswordNotice | null>(null)
  const [unread, setUnread] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const reading = React.useRef<AbortController | null>(null)
  React.useEffect(() => {
    const controller = new AbortController()
    reading.current = controller
    void loadPasswordNotice(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      setUnread(next === undefined)
      if (next !== undefined) setNotice(next)
    })
    return () => controller.abort()
  }, [attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1), { paused: busy })
  const onAnswer = (answer: Answer) => {
    // A read from before the answer must not bring back the notice as it was.
    reading.current?.abort()
    setBusy(true)
    void answerPasswordNotice(answer).then((next) => {
      setBusy(false)
      setFailed(next === undefined)
      if (next !== undefined) setNotice(next)
    })
  }
  return { notice, unread, failed, busy, onAnswer }
}

/** The notice on My day. */
export function PasswordNoticeOnDay() {
  const { notice, failed, busy, onAnswer } = usePasswordNotice()
  return notice === null ? null : (
    <PasswordNoticeSection
      notice={notice}
      failed={failed}
      busy={busy}
      onAnswer={onAnswer}
    />
  )
}

/** Shown on Who gets what while the reminder is off. */
export function PasswordRemindersOff() {
  const { notice, failed, busy, onAnswer } = usePasswordNotice()
  return notice?.off === true ? (
    <RemindersOff failed={failed} busy={busy} onAnswer={onAnswer} />
  ) : null
}

/** The way back once the reminder was turned off. */
export function RemindersOff({ failed, busy, onAnswer }: AnswerProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
      <span>Reminders about written-down passwords are off.</span>
      <Button
        variant="ghost"
        className="min-h-11"
        disabled={busy}
        onClick={() => onAnswer("on")}
      >
        Turn on
      </Button>
      {failed ? (
        <span role="alert" className="text-destructive">
          That was not saved. Try again.
        </span>
      ) : null}
    </div>
  )
}
