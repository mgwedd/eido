"use client"

import * as React from "react"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { cn } from "@eido/ui/lib/utils"
import { InfoTip } from "@/components/info-tip"
import { Note } from "@/components/replies/parts"
import type { ClearNotice } from "@/components/replies/use-clearing"
import { ThingRow } from "@/components/things/marks"

const offlineTitle = (offline: boolean) =>
  offline ? "Unavailable offline" : undefined

/** Beside every Clear: what it does, and what it leaves alone. */
export function ClearTip() {
  return (
    <InfoTip label="What Clear does">
      Takes the conversation off this list until someone writes again. Messages
      itself does not change.
    </InfoTip>
  )
}

/** Clear for one row, where there is room for it; the open row has it under its texts. */
export function ClearButton({
  who,
  offline,
  onClear,
}: {
  who: string
  offline: boolean
  onClear: () => void
}) {
  return (
    <Button
      variant="ghost"
      className="hidden min-h-11 px-3 @sm:inline-flex"
      disabled={offline}
      title={offlineTitle(offline)}
      aria-label={`Clear: ${who}`}
      onClick={onClear}
    >
      Clear
    </Button>
  )
}

/** One conversation in the list of texts to choose from. */
export function ChoiceRow({
  chat,
  title,
  detail,
  aside,
  checked,
  onToggle,
}: {
  chat: string
  title: string
  detail: React.ReactNode
  aside: string | null
  checked: boolean
  onToggle: (checked: boolean) => void
}) {
  return (
    <li className="min-w-0 border-t first:border-t-0">
      <label className="block cursor-pointer">
        <ThingRow
          mark={
            <Checkbox
              data-text-choice={chat}
              checked={checked}
              onCheckedChange={(next) => onToggle(next)}
            />
          }
          title={<bdi className="[overflow-wrap:anywhere]">{title}</bdi>}
          detail={detail}
        >
          <span className="shrink-0 text-sm whitespace-nowrap text-muted-foreground">
            {aside}
          </span>
        </ThingRow>
      </label>
    </li>
  )
}

/** Stays in view under a list that is longer than the screen. */
function Bar({
  full,
  ...props
}: React.ComponentProps<"div"> & { full: boolean }) {
  return (
    <div
      {...props}
      className={cn(
        "sticky bottom-0 z-10 flex flex-wrap items-center gap-x-2 gap-y-1 border-t py-2",
        full ? "bg-background" : "bg-card"
      )}
    />
  )
}

/** Clears what is chosen with one tap. */
export function ChoiceBar({
  full,
  chosen,
  all,
  offline,
  onClear,
  onAll,
  onCancel,
}: {
  full: boolean
  chosen: number
  /** How many can be chosen. */
  all: number
  offline: boolean
  onClear: () => void
  onAll: () => void
  onCancel: () => void
}) {
  return (
    <Bar full={full} role="group" aria-label="Chosen texts">
      <Button
        className="min-h-11 px-4"
        disabled={chosen === 0 || offline}
        title={offlineTitle(offline)}
        onClick={onClear}
      >
        {chosen === 0 ? "Clear" : `Clear ${String(chosen)}`}
      </Button>
      <ClearTip />
      <Button
        variant="ghost"
        className="ml-auto min-h-11 px-3"
        disabled={chosen === all}
        onClick={onAll}
      >
        All {all}
      </Button>
      <Button variant="ghost" className="min-h-11 px-3" onClick={onCancel}>
        Cancel
      </Button>
    </Bar>
  )
}

/** What the last Clear did, with the way back. */
export function ClearedBar({
  full,
  notice,
  offline,
  onUndo,
}: {
  full: boolean
  notice: ClearNotice
  offline: boolean
  onUndo: () => void
}) {
  const button = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => {
    // The button that was pressed went with its row, so the keyboard goes on from here.
    if (
      document.activeElement === null ||
      document.activeElement === document.body
    )
      button.current?.focus({ preventScroll: true })
  }, [])
  return (
    <Bar full={full}>
      <Note alert={notice.alert}>{notice.text}</Note>
      {notice.undo.length === 0 ? null : (
        <Button
          ref={button}
          variant="ghost"
          className="min-h-11 px-3 underline underline-offset-4"
          disabled={notice.undoing || offline}
          title={offlineTitle(offline)}
          onClick={onUndo}
        >
          Undo
        </Button>
      )}
    </Bar>
  )
}
