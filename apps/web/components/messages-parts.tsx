"use client"

import { Check, Copy } from "lucide-react"
import * as React from "react"
import {
  MAX_OPEN_CONVERSATIONS,
  type GateMessagesConversations,
} from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import type { MessagesRow, NamedHandle, RowPart } from "@/lib/messages-choice"
import { formatLastActivity } from "@/lib/messages-conversations"
import { NAMES_QUESTION, NAMES_SWITCH } from "@/lib/messages-setup"

/** The change and its buttons under a long list. At full size it stays in view. */
export function ChangeBar({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <section
      aria-label={label}
      className="flex flex-wrap items-center gap-3 border-t py-3 in-data-full-size:sticky in-data-full-size:bottom-0 in-data-full-size:z-10 in-data-full-size:bg-background in-data-full-size:pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      {children}
    </section>
  )
}

/** A change that waits for the owner, dashed as everything that does. */
export function WaitingChip({ children }: { children: string }) {
  return (
    <Badge variant="outline" className="border-dashed border-wait text-wait">
      {children}
    </Badge>
  )
}

function Handle({ handle, name }: NamedHandle) {
  return (
    <span className="break-words">
      {name === null ? null : <bdi>{name} </bdi>}
      <bdi className="font-mono">{handle}</bdi>
    </span>
  )
}

/**
 * Who a row is: the name with the number or address under it, or the handle alone. A group shows
 * its title and everyone in it. Names wrap and are never cut off.
 */
export function RowName({ row }: { row: MessagesRow }) {
  const { title, handles, group, chats } = row
  const person = !group && handles.length === 1
  const top = title ?? (group ? `Group of ${handles.length}` : null)
  if (top === null && person)
    return (
      <span className="min-w-0 font-mono text-sm break-words">
        {handles.map(({ handle }) => handle)}
      </span>
    )
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {top === null ? null : (
        <bdi className="text-sm font-medium break-words">{top}</bdi>
      )}
      <span className="text-xs font-normal break-words text-muted-foreground">
        {handles.length === 0 && title === null
          ? chats.map(({ guid }) => guid)
          : handles.map((entry, index) => (
              <React.Fragment key={entry.handle}>
                {index === 0 ? null : ", "}
                <Handle
                  handle={entry.handle}
                  name={person ? null : entry.name}
                />
              </React.Fragment>
            ))}
      </span>
    </span>
  )
}

/** "iMessage, SMS · Yesterday": the services of these chats and when the last text came or went. */
export function chatsText(chats: RowPart["chats"], now: Date): string {
  const services = [...new Set(chats.map((chat) => chat.service))].join(", ")
  // The reader lists the newest chat first.
  const newest = chats.find((chat) => chat.lastMessageAt !== null)
  return `${services} · ${formatLastActivity(newest?.lastMessageAt ?? null, now)}`
}

const LIMIT = MAX_OPEN_CONVERSATIONS.toLocaleString("en-US")

/** Said once a choice opens as many chats as eido reads at once; nothing before that. */
export function LimitNote({
  count,
  everyone,
}: {
  count: number
  everyone: boolean
}) {
  if (count < MAX_OPEN_CONVERSATIONS) return null
  return (
    <p data-region="messages-limit" className="text-sm">
      {everyone
        ? `eido reads ${LIMIT} chats at most: the most recent ones are open.`
        : `eido reads ${LIMIT} chats at most. Close one to open another.`}
    </p>
  )
}

const COPIED_MS = 2_000

/** A command to run on the Mac, whole and easy to select, with a button that copies it. */
export function CommandBlock({ command }: { command: string }) {
  const [state, setState] = React.useState<"idle" | "copied" | "failed">("idle")
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined)
  React.useEffect(() => () => clearTimeout(timer.current), [])

  const copy = async () => {
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(command)
      setState("copied")
      timer.current = setTimeout(() => setState("idle"), COPIED_MS)
    } catch {
      setState("failed")
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2 rounded-xl border bg-muted/50 py-1 pr-1 pl-3">
        <code className="min-w-0 flex-1 font-mono text-sm break-words select-all">
          {command}
        </code>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          aria-label={`Copy ${command}`}
          onClick={() => void copy()}
        >
          {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
          {state === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {state === "failed" ? (
        <p role="alert" className="text-xs text-muted-foreground">
          Could not copy. Select the command instead.
        </p>
      ) : null}
    </div>
  )
}

/** What a press that asks something of the Mac is doing. */
export type AskState = "idle" | "asking" | "failed"

/** One line that offers names while there are none, or says where macOS keeps the switch. */
export function NamesOffer({
  contacts,
  state,
  onAsk,
}: {
  contacts: GateMessagesConversations["contacts"]
  state: AskState
  onAsk: () => void
}) {
  if (contacts === "granted" || contacts === "unknown") return null
  if (contacts === "denied")
    return (
      <p data-region="messages-names" className="text-sm text-muted-foreground">
        No names yet. {NAMES_SWITCH}
      </p>
    )
  return (
    <div
      data-region="messages-names"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground"
    >
      <p className="min-w-0 flex-1 basis-56">
        {state === "failed" ? (
          <span role="alert">Could not ask for names. Try again.</span>
        ) : (
          NAMES_QUESTION
        )}
      </p>
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        disabled={state === "asking"}
        aria-busy={state === "asking"}
        onClick={onAsk}
      >
        {state === "asking" ? "Answer on the Mac…" : "Show names"}
      </Button>
    </div>
  )
}
