"use client"

import * as React from "react"
import Link from "next/link"

import type { PasswordNotice, PasswordNoticeAnswer } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { answerPasswordNotice, loadPasswordNotice } from "@/lib/access/api"
import { formatDocumentDate, formatSourceLabel } from "@/lib/documents"
import { buildViewerUrl } from "@/lib/viewer-url"

type Answer = PasswordNoticeAnswer["answer"]

/** An item by its title, or by where it is and its day: a conversation has no title of its own. */
const nameOf = ({
  title = "",
  source,
  occurredAt,
}: PasswordNotice["items"][number]): string =>
  title !== ""
    ? title
    : [
        formatSourceLabel(source),
        ...(occurredAt === undefined ? [] : [formatDocumentDate(occurredAt)]),
      ].join(" · ")

/**
 * One calm reminder that a password someone wrote down is safer in a password manager. It names
 * the items and never the password. Nothing shows when there is none, or once it is turned off.
 */
export function PasswordNoticeCard({
  notice,
  failed,
  busy,
  onAnswer,
}: {
  notice: PasswordNotice
  failed: boolean
  busy: boolean
  onAnswer: (answer: Answer) => void
}) {
  const id = React.useId()
  if (notice.off || notice.count === 0) return null
  const hidden = notice.count - notice.items.length
  return (
    <Card role="region" aria-labelledby={id}>
      <CardContent className="flex flex-col gap-3 text-sm">
        <h2 id={id} className="font-medium">
          {notice.count === 1
            ? "A password is written down in one item"
            : `A password is written down in ${String(notice.count)} items`}
        </h2>
        <ul className="flex flex-col">
          {notice.items.map((item) => (
            <li key={item.documentId}>
              <Link
                href={buildViewerUrl(
                  encodeURIComponent(item.documentId),
                  null,
                  "/"
                )}
                className="flex min-h-11 items-center truncate underline underline-offset-4"
              >
                {nameOf(item)}
              </Link>
            </li>
          ))}
        </ul>
        {hidden > 0 ? (
          <p className="text-muted-foreground">{`and ${String(hidden)} more`}</p>
        ) : null}
        <p>A password manager is a safer place for it.</p>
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
          <p role="alert" className="text-destructive">
            That was not saved. Try again.
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

/** Reads the notice from core and sends the owner's answer. Null until it is known. */
function usePasswordNotice() {
  const [notice, setNotice] = React.useState<PasswordNotice | null>(null)
  const [failed, setFailed] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadPasswordNotice(controller.signal).then((next) => {
      if (!controller.signal.aborted && next !== undefined) setNotice(next)
    })
    return () => controller.abort()
  }, [attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1), { paused: busy })
  const onAnswer = (answer: Answer) => {
    setBusy(true)
    void answerPasswordNotice(answer).then((next) => {
      setBusy(false)
      setFailed(next === undefined)
      if (next !== undefined) setNotice(next)
    })
  }
  return { notice, failed, busy, onAnswer }
}

/** The notice on Today. */
export function PasswordNoticeOnToday() {
  const { notice, ...rest } = usePasswordNotice()
  return notice === null ? null : (
    <PasswordNoticeCard notice={notice} {...rest} />
  )
}

/** The way back once the reminder was turned off. */
export function PasswordRemindersOff() {
  const { notice, failed, busy, onAnswer } = usePasswordNotice()
  if (notice?.off !== true) return null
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
