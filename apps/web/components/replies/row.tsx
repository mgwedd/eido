"use client"

import * as React from "react"
import { ChevronDown, ChevronRight, Mail, MessageSquare } from "lucide-react"
import { Button } from "@eido/ui/components/button"
import { Note } from "@/components/replies/parts"
import type { Closing } from "@/components/replies/use-closing"
import { Dot, type Mark } from "@/components/things/marks"
import { INJECTION_CHIP_LABEL } from "@/lib/injection"
import type { TextGist } from "@/lib/replies/texts"
import type { Channel } from "@/lib/replies/waiter"

const CHANNELS = {
  mail: { Icon: Mail, text: "by email" },
  text: { Icon: MessageSquare, text: "by text" },
} as const

/** What a row and what it opens share: where they stand in the wide, two-column form. */
const LIST_CELL = "min-w-0 border-t @3xl:in-data-full:col-start-1"

/** The heading of a quieter group, which opens it. */
export function Group({
  title,
  open,
  onToggle,
  children,
}: {
  title: string
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  const id = React.useId()
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <section aria-labelledby={id} className="contents">
      <h3 className={LIST_CELL}>
        <Button
          id={id}
          variant="ghost"
          className="-ml-3 min-h-11 max-w-full justify-start gap-2 px-3 whitespace-normal text-muted-foreground"
          aria-expanded={open}
          onClick={onToggle}
        >
          <Chevron aria-hidden />
          {title}
        </Button>
      </h3>
      {open ? (
        <ul aria-labelledby={id} className="contents">
          {children}
        </ul>
      ) : null}
    </section>
  )
}

/** The quiet line above rows that stand apart from the ones before them. */
export function Divider({
  id,
  aside,
  children,
}: {
  id: string
  aside: React.ReactNode
  children: string
}) {
  return (
    <div className={`${LIST_CELL} flex min-h-11 items-center gap-2`}>
      <h3 id={id} className="text-sm font-medium text-muted-foreground">
        {children}
      </h3>
      {aside}
    </div>
  )
}

/** What a text conversation is about, and in words what is wrong with that. */
export function Gist({ topic, detail, steered, outOfDate }: TextGist) {
  return (
    <>
      <bdi className="line-clamp-2 [overflow-wrap:anywhere]">
        {topic === null ? null : (
          <span className="text-foreground">{topic}: </span>
        )}
        {detail}
      </bdi>
      {steered || outOfDate ? (
        <span className="block">
          {steered ? (
            <span className="text-destructive">{INJECTION_CHIP_LABEL}</span>
          ) : null}
          {steered && outOfDate ? ", " : null}
          {outOfDate ? "summary out of date" : null}
        </span>
      ) : null}
    </>
  )
}

/** One conversation: a line that opens it in place, or beside the list when there is room. */
export function ReplyRow({
  itemKey,
  title,
  detail,
  unread,
  aside,
  channel,
  mark,
  open,
  staysOpen,
  closing,
  offline,
  failed,
  onToggle,
  onUndo,
  action,
  children,
}: {
  itemKey: string
  title: string
  detail: React.ReactNode
  unread: boolean
  /** How long, by when or how many, on the right. */
  aside: string | null
  channel?: Channel
  /** Only a reply that is owed has one: the line it is the start of. */
  mark?: Mark
  open: boolean
  /** Full size always shows one, so a press on the open row closes nothing. */
  staysOpen: boolean
  closing: Closing
  offline: boolean
  /** Why the last Done or Undo did not work. */
  failed: string | null
  onToggle: () => void
  onUndo: () => void
  /** What can be done from the row while it is closed. */
  action?: React.ReactNode
  /** The conversation, while it is open. */
  children: React.ReactNode
}) {
  const id = React.useId()
  const kind = channel === undefined ? undefined : CHANNELS[channel]
  const done = closing.status === "done"
  return (
    <li data-reply-item={itemKey} className="contents">
      <div
        className={`${LIST_CELL} flex flex-col [li:first-child>&]:border-t-0`}
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-reply-row={itemKey}
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            aria-disabled={open && staysOpen ? true : undefined}
            onClick={() => {
              if (!open || !staysOpen) onToggle()
            }}
            className="flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg py-1.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30 @3xl:in-data-full:px-2 @3xl:in-data-full:aria-expanded:bg-muted [&_[data-row-title]]:underline-offset-4 [&:hover_[data-row-title]]:underline"
          >
            {mark === undefined ? null : (
              <span className="flex w-3.5 shrink-0 justify-center">
                <Dot mark={done ? "so" : mark} />
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-medium [overflow-wrap:anywhere]">
                <bdi data-row-title>{title}</bdi>
                {unread ? (
                  <>
                    <span
                      aria-hidden
                      data-unread
                      className="ml-2 inline-block size-2 rounded-full bg-foreground align-middle"
                    />
                    <span className="sr-only">, unread</span>
                  </>
                ) : null}
              </span>
              <span className="text-sm text-muted-foreground">{detail}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground">
              {kind === undefined ? null : (
                <>
                  <kind.Icon aria-hidden className="size-4" />
                  <span className="sr-only">{kind.text}, </span>
                </>
              )}
              <span
                role={done ? "status" : undefined}
                className="whitespace-nowrap"
              >
                {done ? "done" : aside}
              </span>
            </span>
          </button>
          {done && closing.closed.length > 0 ? (
            <Button
              variant="ghost"
              className="min-h-11 px-3"
              disabled={offline}
              title={offline ? "Unavailable offline" : undefined}
              aria-label={`Undo: ${title}`}
              onClick={onUndo}
            >
              Undo
            </Button>
          ) : null}
          {open ? null : action}
        </div>
        {failed === null ? null : (
          <div className="pb-2">
            <Note alert>{failed}</Note>
          </div>
        )}
      </div>
      {open ? (
        <OpenPane id={id} label={title}>
          {children}
        </OpenPane>
      ) : null}
    </li>
  )
}

/** Under its row; beside the whole list, and staying in view, when there is room. */
export function OpenPane({
  id,
  label,
  children,
}: {
  id?: string
  label: string
  children: React.ReactNode
}) {
  return (
    <div
      id={id}
      role="region"
      aria-label={label}
      className="flex min-w-0 flex-col gap-3 pt-1 pb-4 @3xl:in-data-full:sticky @3xl:in-data-full:top-14 @3xl:in-data-full:col-start-2 @3xl:in-data-full:row-[1/span_999] @3xl:in-data-full:max-h-[calc(100dvh-4.5rem)] @3xl:in-data-full:self-start @3xl:in-data-full:overflow-y-auto @3xl:in-data-full:px-1"
    >
      {children}
    </div>
  )
}
