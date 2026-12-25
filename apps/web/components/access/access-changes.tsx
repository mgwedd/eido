"use client"

import * as React from "react"

import type { AccessConfirm } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  AfterRows,
  ArrowText,
  ChangeRows,
  GroupRows,
  SaveNotice,
  type BarNotice,
  type DraftWords,
} from "@/components/access/access-bar"
import { ConfirmButton } from "@/components/confirm/confirm-button"

/**
 * Everything a draft opens, one line each, and the one button that signs it. It takes the place of
 * the bar when there is more than the bar can list, so no signature covers a line left out.
 */
export function AccessChanges({
  words,
  strength,
  busy,
  notice,
  onSave,
  onBack,
}: {
  words: DraftWords
  strength: AccessConfirm
  busy: boolean
  notice: BarNotice | null
  onSave: () => Promise<void>
  onBack: () => void
}) {
  const id = React.useId()
  const heading = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => heading.current?.focus(), [])
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-3 px-4 py-4 text-sm @2xl/access:px-6"
    >
      <h2
        id={id}
        ref={heading}
        tabIndex={-1}
        className="text-base font-semibold outline-none"
      >
        Allow all of this?
      </h2>
      {words.dial === undefined ? null : (
        <p>
          <ArrowText text={words.dial} />
        </p>
      )}
      <ChangeRows rows={words.opens} />
      <GroupRows groups={words.groups} />
      <AfterRows words={words} />
      <SaveNotice notice={notice} />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={onBack}
        >
          Back
        </Button>
        <ConfirmButton
          strength={strength}
          action="Allow"
          className="min-h-11"
          busy={busy}
          onConfirm={onSave}
        />
      </div>
    </section>
  )
}
