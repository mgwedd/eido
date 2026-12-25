"use client"

import * as React from "react"
import { ChevronRight } from "lucide-react"

import { LAPSE_REASONS } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { goToUnlock } from "@/components/approval-parts"
import { Exact } from "@/components/exact"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { OutcomeLine } from "@/components/trace-lines"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { formatDayTime } from "@/lib/activity"
import { isOver, proposeAgain } from "@/lib/approval/sign"
import { againFailureText, type LapsedIntent } from "@/lib/queue/lapsed"
import { exact } from "@/lib/replies/plain"
import { describeKind } from "@/lib/today"

export type AgainHandlers = {
  /** A new proposal with the same change now waits. */
  onProposed: (intentId: string) => void
  /** It cannot be put up again, now or later, so its row may go; `why` says so. */
  onOver?: (why: string) => void
}

/** Puts a lapsed change up again: it then waits for approval like any other. */
export function ProposeAgain({
  intentId,
  title,
  onProposed,
  onOver,
}: AgainHandlers & { intentId: string; title: string }) {
  const [state, setState] = React.useState<{
    busy: boolean
    problem?: string
  }>({ busy: false })
  // Outside the render, so a second press in the same tick finds the first one running.
  const running = React.useRef(false)
  const press = async () => {
    if (running.current) return
    running.current = true
    setState({ busy: true })
    const result = await proposeAgain(intentId)
    running.current = false
    if (result.ok) {
      setState({ busy: false })
      return onProposed(result.value.intentId)
    }
    if (result.error.code === "unauthenticated") return goToUnlock()
    const problem = againFailureText(result.error)
    setState({ busy: false, problem })
    if (isOver(result.error.code)) onOver?.(problem)
  }
  return (
    <>
      <Button
        variant="outline"
        className="min-h-11 @md:min-h-9"
        aria-label={`Propose again: ${exact(title)}`}
        aria-busy={state.busy || undefined}
        onClick={() => void press()}
      >
        {state.busy ? "Proposing…" : "Propose again"}
      </Button>
      {state.problem === undefined ? null : (
        <div className="basis-full">
          <OutcomeLine role="alert">{state.problem}</OutcomeLine>
        </div>
      )}
    </>
  )
}

/** A row with what can be done about it beside it, or under it where the card is narrow. */
export function RowWithAgain({
  row,
  children,
}: {
  row: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 [&>button]:ml-6.5">
      <div className="min-w-0 grow basis-60">{row}</div>
      {children}
    </div>
  )
}

function LapsedRow({
  item,
  title,
  named,
  now,
  againFor,
}: {
  item: LapsedIntent
  title: string
  /** A link led to this one. */
  named: boolean
  now: Date
  againFor: (id: string) => AgainHandlers
}) {
  const row = React.useRef<HTMLLIElement>(null)
  React.useEffect(() => {
    if (named) row.current?.scrollIntoView({ block: "nearest" })
  }, [named])
  return (
    <li ref={row} data-lapsed={item.id} className="py-1.5">
      <RowWithAgain
        row={
          <ThingRow
            mark={<Dot mark="past" />}
            title={<Exact>{title}</Exact>}
            detail={
              <span role={named ? "status" : undefined}>
                {LAPSE_REASONS[item.reason]},{" "}
                <time dateTime={item.lapsedAt}>
                  {formatDayTime(item.lapsedAt, now)}
                </time>
              </span>
            }
          />
        }
      >
        {item.again ? (
          <ProposeAgain
            intentId={item.id}
            title={title}
            {...againFor(item.id)}
          />
        ) : null}
      </RowWithAgain>
    </li>
  )
}

/** Mounted while the fold is open, so the to-dos behind it are named only then. */
function LapsedRows({
  items,
  namedId,
  ...props
}: {
  items: readonly LapsedIntent[]
  /** The one a link led to. */
  namedId: string | undefined
  now: Date
  againFor: (id: string) => AgainHandlers
}) {
  const todos = useThingsTodos(items)
  return (
    <ThingRows aria-label="Lapsed">
      {items.map((item) => (
        <LapsedRow
          key={item.id}
          item={item}
          title={
            item.title ??
            (todos.get(item.thingsTodoId ?? "")?.title ||
              describeKind(item.kind))
          }
          named={item.id === namedId}
          {...props}
        />
      ))}
    </ThingRows>
  )
}

/** "3 lapsed", under what waits: nobody decided them in time. They wait for nothing. */
export function LapsedFold({
  open,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof LapsedRows> & {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="flex flex-col"
    >
      <CollapsibleTrigger className="group/lapsed flex min-h-11 items-center gap-1 self-start rounded-lg text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30 @md:min-h-8">
        {props.items.length} lapsed
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 transition-transform group-aria-expanded/lapsed:rotate-90 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <LapsedRows {...props} />
      </CollapsibleContent>
    </Collapsible>
  )
}
