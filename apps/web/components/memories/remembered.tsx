"use client"

import * as React from "react"
import { Check, Undo2 } from "lucide-react"
import type { AskRemembered } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { TraceIcon, TraceLine, TraceTitle } from "@eido/ui/components/trace"
import { RuleLink } from "@/components/memories/rule-link"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { changeMemory, deleteMemory } from "@/lib/memories"
import { nextUndoState } from "@/lib/undo"

/** Takes back what a turn saved. One that is no longer there counts: it is not kept either way. */
async function takeBack({ id, before }: AskRemembered): Promise<boolean> {
  if (before === undefined) return (await deleteMemory(id)) !== "failed"
  const { status } = await changeMemory(id, before)
  return status === "saved" || status === "gone"
}

function RememberedLine({
  item,
  onUndone,
}: {
  item: AskRemembered
  onUndone: () => void
}) {
  const [state, dispatch] = React.useReducer(nextUndoState, "idle")
  const line = React.useRef<HTMLLIElement>(null)
  /** The button had the keyboard when it went away, so the word that took its place gets it. */
  const held = React.useRef(false)

  async function undo() {
    if (state === "undoing") return
    dispatch("start")
    const done = await takeBack(item)
    held.current = line.current?.contains(document.activeElement) === true
    dispatch(done ? "confirmed" : "unconfirmed")
    if (done) onUndone()
  }

  if (state === "undone")
    return (
      <li className="flex min-h-11 items-center">
        <TraceLine
          role="status"
          tabIndex={-1}
          ref={(undone) => {
            if (held.current) undone?.focus()
            held.current = false
          }}
          className="rounded-lg outline-none"
        >
          <TraceIcon>
            <Undo2 />
          </TraceIcon>
          <TraceTitle>Undone</TraceTitle>
        </TraceLine>
      </li>
    )
  return (
    <li ref={line} className="flex flex-col text-sm">
      <div className="flex min-w-0 items-start gap-1">
        <TraceLine className="items-start py-3">
          <TraceIcon className="mt-0.5">
            <Check />
          </TraceIcon>
          <TraceTitle className="[overflow-wrap:anywhere] whitespace-normal">
            {item.before === undefined ? "Remembered: " : "Changed: "}
            <span className="text-foreground">{item.text}</span>
          </TraceTitle>
        </TraceLine>
        <Button
          variant="ghost"
          className="min-h-11 aria-disabled:opacity-50"
          disabled={state === "undoing"}
          focusableWhenDisabled
          aria-label={state === "undoing" ? undefined : `Undo: ${item.text}`}
          onClick={() => void undo()}
        >
          {state === "undoing" ? <span role="status">Undoing…</span> : "Undo"}
        </Button>
      </div>
      {state === "failed" && (
        <p role="alert" className="pb-2 pl-6 text-destructive">
          Could not undo. Try again.
        </p>
      )}
      {item.suggestsRule && (
        <RuleLink className="-mt-2 self-start pl-6 text-muted-foreground" />
      )}
    </li>
  )
}

/** Under an answer: what its question had eido remember, each with a way to take it back. */
export function Remembered({ items }: { items?: readonly AskRemembered[] }) {
  // An open list of memories reads again when one was saved here, and when one was taken back.
  const tellOthers = useSettingsChanged(() => undefined)
  const any = items !== undefined && items.length > 0
  React.useEffect(() => {
    if (any) tellOthers()
  }, [any, tellOthers])
  if (!any) return null
  return (
    <ul aria-label="Remembered" className="flex min-w-0 flex-col">
      {items.map((item) => (
        <RememberedLine key={item.id} item={item} onUndone={tellOthers} />
      ))}
    </ul>
  )
}
