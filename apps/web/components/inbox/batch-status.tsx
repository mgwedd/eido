"use client"

import * as React from "react"
import { ChevronDown, CircleCheck, CircleSlash } from "lucide-react"
import type { GateMailSortStatus } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Progress } from "@eido/ui/components/progress"
import { OutcomeLine } from "@/components/trace-lines"
import {
  announcement,
  count,
  outcomeWords,
  percent,
  runningWords,
  skippedWords,
  undoUntilWords,
} from "@/lib/inbox/words"

type Act = (action: "stop" | "undo", group?: number) => Promise<boolean>
/** What was pressed and has no answer yet: Stop, Undo, or one group's Undo by its place. */
type Doing = "stop" | "undo" | number

function Groups({
  status,
  canUndo,
  doing,
  onUndo,
}: {
  status: GateMailSortStatus
  canUndo: boolean
  doing: Doing | undefined
  onUndo: (group: number) => void
}) {
  return (
    <ul className="divide-y">
      {status.groups.map((group, index) => (
        <li key={index} className="flex min-h-12 items-center gap-3 text-sm">
          <span className="min-w-0 flex-1 break-words">
            <bdi>{group.name}</bdi>
          </span>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {group.undone > 0
              ? `${count(group.undone)} put back`
              : count(group.done)}
          </span>
          {canUndo && group.done > 0 && group.undone === 0 ? (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={doing !== undefined}
              aria-label={`Undo ${group.name}`}
              onClick={() => onUndo(index)}
            >
              {doing === index ? "Undoing…" : "Undo"}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

/** One batch: how far it is, then what it did, what it left alone and its Undo. */
export function BatchStatus({
  status,
  name,
  onAct,
}: {
  status: GateMailSortStatus
  /** The mail service it is on. The gate has one account of each. */
  name: string
  onAct: Act
}) {
  const { state } = status
  const [doing, setDoing] = React.useState<Doing>()
  const [failed, setFailed] = React.useState<"stop" | "undo">()
  const id = React.useId()

  const act = async (what: Doing) => {
    setFailed(undefined)
    setDoing(what)
    const action = what === "stop" ? "stop" : "undo"
    const taken = await onAct(
      action,
      typeof what === "number" ? what : undefined
    )
    // Stop ends the run after the messages in hand, so it stays pressed until the state says so.
    if (!taken || what !== "stop") setDoing(undefined)
    if (!taken) setFailed(action)
  }
  // The run it was pressed for is over.
  const [seen, setSeen] = React.useState(state)
  if (seen !== state) {
    setSeen(state)
    setDoing(undefined)
  }

  const moving =
    state === "running" || state === "paused" || state === "undoing"
  const canUndo =
    !moving && status.undoUntil !== null && status.done > status.undone
  const reasons = skippedWords(status.skipped)
  const undoLeft = status.groups.some(
    (group) => group.done > 0 && group.undone === 0
  )

  return (
    <section
      aria-labelledby={id}
      data-sort={status.intentId}
      className="flex flex-col gap-2.5"
    >
      <p role="status" className="sr-only">
        {announcement(status, name)}
      </p>
      {moving ? (
        <>
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-col">
              <h3
                id={id}
                data-focus
                tabIndex={-1}
                className="font-medium break-words outline-none"
              >
                {name}
              </h3>
              <p className="text-sm text-muted-foreground tabular-nums">
                {runningWords(status, name)}
              </p>
            </div>
            {state === "undoing" ? null : (
              <Button
                variant="outline"
                className="min-h-11"
                disabled={doing !== undefined}
                aria-label={`Stop ${name}`}
                onClick={() => void act("stop")}
              >
                {doing === "stop" ? "Stopping…" : "Stop"}
              </Button>
            )}
          </div>
          <Progress
            value={percent(status)}
            aria-labelledby={id}
            className={`[&_[data-slot=progress-indicator]]:motion-reduce:transition-none ${state === "paused" ? "opacity-50" : ""}`}
          />
        </>
      ) : (
        <>
          <div className="flex items-start gap-3">
            {state === "failed" ? (
              <CircleSlash
                aria-hidden
                className="mt-1 size-4 shrink-0 text-destructive"
              />
            ) : (
              <CircleCheck aria-hidden className="mt-1 size-4 shrink-0" />
            )}
            <div className="flex min-w-0 flex-1 flex-col">
              <h3
                id={id}
                data-focus
                tabIndex={-1}
                className="font-medium break-words tabular-nums outline-none"
              >
                {outcomeWords(status)}
              </h3>
              <p className="text-sm break-words text-muted-foreground">
                {name}
                {canUndo && status.undoUntil !== null
                  ? ` · ${undoUntilWords(status.undoUntil)}`
                  : null}
              </p>
            </div>
            {canUndo && undoLeft ? (
              <Button
                variant="outline"
                className="min-h-11"
                disabled={doing !== undefined}
                aria-label={`Undo all in ${name}`}
                onClick={() => void act("undo")}
              >
                {doing === "undo" ? "Undoing…" : "Undo"}
              </Button>
            ) : null}
          </div>
          {reasons.length > 0 || status.groups.length > 1 ? (
            <Collapsible>
              <CollapsibleTrigger className="group/more flex min-h-11 items-center gap-2 rounded-lg text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30">
                {reasons.length > 0 && status.groups.length > 1
                  ? "Groups, and what was left"
                  : reasons.length > 0
                    ? "What was left"
                    : "Groups"}
                <ChevronDown
                  aria-hidden
                  className="size-4 transition-transform group-data-panel-open/more:rotate-180 motion-reduce:transition-none"
                />
              </CollapsibleTrigger>
              <CollapsibleContent>
                {reasons.length > 0 ? (
                  <ul className="pb-2 text-sm text-muted-foreground">
                    {reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : null}
                {status.groups.length > 1 ? (
                  <Groups
                    status={status}
                    canUndo={canUndo}
                    doing={doing}
                    onUndo={(group) => void act(group)}
                  />
                ) : null}
              </CollapsibleContent>
            </Collapsible>
          ) : null}
        </>
      )}
      {failed === undefined ? null : (
        <OutcomeLine role="alert">
          {failed === "stop"
            ? "Could not stop it. Try again."
            : "Could not undo it. Try again."}
        </OutcomeLine>
      )}
    </section>
  )
}
