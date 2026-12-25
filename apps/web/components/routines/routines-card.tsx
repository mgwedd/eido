"use client"

import * as React from "react"
import { ChevronLeft } from "lucide-react"

import type { GateRoutineSuggestion } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { ListNote } from "@/components/list-parts"
import type { Write } from "@/components/routines/routine-body"
import { RoutineList } from "@/components/routines/routine-list"
import {
  RoutineSentenceForm,
  UnsavedRoutine,
} from "@/components/routines/routine-new"
import { RoutineOne } from "@/components/routines/routine-one"
import { RoutinesState, Unverified } from "@/components/routines/routines-state"
import {
  useRoutineSave,
  type RoutineSaver,
} from "@/components/routines/use-routine-save"
import { useThingTitle, type ThingProps } from "@/components/things/context"
import { useNow } from "@/hooks/use-now"
import { useRoutines, type Routines } from "@/hooks/use-routines"
import { momentInWords } from "@/lib/routines/dates"
import { sameRoutine } from "@/lib/routines/edit"

type View =
  { at: "list" } | { at: "one" | "suggested"; id: string } | { at: "new" }

/** The draft of a routine that has no id anybody knows yet. No routine can be called this. */
const NEW = "+"

/** A routine Claude suggested. The owner can change it before they turn it on, or turn it down. */
function Suggested({
  suggestion,
  draft,
  routines,
  saver,
  now,
  back,
  onDraft,
  onSaved,
  onDeclined,
}: {
  suggestion: GateRoutineSuggestion
  draft: Write | undefined
  routines: Routines
  saver: RoutineSaver
  now: Date
  back: React.ReactNode
  onDraft: (draft: Write) => void
  onSaved: () => void
  onDeclined: () => void
}) {
  const [declining, setDeclining] = React.useState(false)
  const { id, at, routine } = suggestion
  return (
    <UnsavedRoutine
      write={draft ?? { routine, open: [] }}
      routines={routines}
      saver={saver}
      now={now}
      // The gate knows by its id that this one is answered.
      finish={(made) => ({ ...made, id })}
      onWrite={onDraft}
      onSaved={onSaved}
      aside={
        <Button
          variant="outline"
          className="min-h-11"
          disabled={declining || saver.busy}
          onClick={() => {
            setDeclining(true)
            void routines.decline(id).then((done) => {
              if (done) return onDeclined()
              setDeclining(false)
              saver.say({
                role: "alert",
                text: "That was not saved. Try again.",
              })
            })
          }}
        >
          Turn down
        </Button>
      }
    >
      {back}
      <Unverified view={routines.view} />
      <p className="text-sm text-muted-foreground">
        {`Claude suggested this on ${momentInWords(new Date(at), routines.timezone)}. It does nothing until you turn it on.`}
      </p>
    </UnsavedRoutine>
  )
}

/** What a link names, when it is there. */
function startView(
  { view }: Routines,
  { routine, suggested }: ThingProps["params"]
): View {
  if (view.suggested.some(({ id }) => id === suggested))
    return { at: "suggested", id: suggested ?? "" }
  if (view.routines.some((held) => held.routine.id === routine))
    return { at: "one", id: routine ?? "" }
  return { at: "list" }
}

function Ready({
  params,
  routines,
}: {
  params: ThingProps["params"]
  routines: Routines
}) {
  const now = useNow()
  const saver = useRoutineSave(routines)
  const [at, setAt] = React.useState<View>(() => startView(routines, params))
  /** What the owner wrote and did not save, by routine, so that looking at another loses none. */
  const [drafts, setDrafts] = React.useState<ReadonlyMap<string, Write>>(
    new Map()
  )
  /** The link was to one that is no longer there, which the list says until the owner moves on. */
  const [gone, setGone] = React.useState(
    at.at === "list" && Object.keys(params).length > 0
  )
  const root = React.useRef<HTMLDivElement>(null)
  const { view } = routines

  const setDraft = (id: string, draft: Write | undefined) =>
    setDrafts((current) => {
      const next = new Map(current)
      if (draft === undefined) next.delete(id)
      else next.set(id, draft)
      return next
    })
  const held =
    at.at === "one"
      ? view.routines.find(({ routine }) => routine.id === at.id)
      : undefined
  const suggestion =
    at.at === "suggested"
      ? view.suggested.find(({ id }) => id === at.id)
      : undefined
  const draft =
    at.at === "list" ? undefined : drafts.get(at.at === "new" ? NEW : at.id)

  // The focus goes where the owner went: into what opened, or back to the row it opened from. What
  // a save came to takes it itself.
  const [from, setFrom] = React.useState<string>()
  const said = saver.notice !== null
  const moved = React.useEffectEvent(() => {
    if (said) return
    const row =
      at.at === "list" && from !== undefined
        ? root.current?.querySelector<HTMLElement>(
            `[data-routine="${CSS.escape(from)}"]`
          )
        : null
    ;(row ?? root.current)?.focus()
  })
  const mounted = React.useRef(false)
  React.useEffect(() => {
    if (mounted.current) moved()
    mounted.current = true
  }, [at])

  const go = (to: View) => {
    saver.say(null)
    setGone(false)
    setFrom("id" in at ? at.id : undefined)
    setAt(to)
  }
  useThingTitle(
    held?.routine.name ??
      // Its own name stands over its sentence, where it can be changed.
      (suggestion !== undefined
        ? "Suggested by Claude"
        : at.at === "new"
          ? "New routine"
          : null)
  )
  const back = (
    <Button
      variant="ghost"
      className="-ml-3 min-h-11 self-start px-3 text-muted-foreground"
      onClick={() => go({ at: "list" })}
    >
      <ChevronLeft aria-hidden data-icon="inline-start" />
      All routines
    </Button>
  )
  /** A routine that was just turned on, in the place of the draft it was. */
  const shown = (id: string, was: string) => {
    setDraft(was, undefined)
    setAt({ at: "one", id })
  }

  const body = () => {
    if (held !== undefined)
      return (
        <RoutineOne
          key={held.routine.id}
          held={held}
          draft={draft}
          routines={routines}
          saver={saver}
          now={now}
          back={back}
          // One that says what is in force is no draft: it would undo a change made elsewhere.
          onDraft={(next) =>
            setDraft(
              held.routine.id,
              next === undefined || sameRoutine(next.routine, held.routine)
                ? undefined
                : next
            )
          }
          onDeleted={() => {
            setDraft(held.routine.id, undefined)
            setAt({ at: "list" })
          }}
        >
          <Unverified view={view} />
        </RoutineOne>
      )
    if (suggestion !== undefined)
      return (
        <Suggested
          key={suggestion.id}
          suggestion={suggestion}
          draft={draft}
          routines={routines}
          saver={saver}
          now={now}
          back={back}
          onDraft={(next) => setDraft(suggestion.id, next)}
          onSaved={() => shown(suggestion.id, suggestion.id)}
          onDeclined={() => {
            setDraft(suggestion.id, undefined)
            setAt({ at: "list" })
            saver.say({ role: "status", text: "Turned down." })
          }}
        />
      )
    // One that is gone from the list, with what the owner wrote in it, can be turned on again.
    if (draft !== undefined)
      return (
        <UnsavedRoutine
          write={draft}
          routines={routines}
          saver={saver}
          now={now}
          onWrite={(next) => setDraft("id" in at ? at.id : NEW, next)}
          onSaved={({ id }) => shown(id, "id" in at ? at.id : NEW)}
          aside={
            <Button
              variant="outline"
              className="min-h-11"
              disabled={saver.busy}
              onClick={() => {
                setDraft("id" in at ? at.id : NEW, undefined)
                go(at.at === "new" ? { at: "new" } : { at: "list" })
              }}
            >
              Discard
            </Button>
          }
        >
          {back}
          <Unverified view={view} />
        </UnsavedRoutine>
      )
    if (at.at === "new")
      return (
        <>
          {back}
          <RoutineSentenceForm
            onStart={(write) => {
              setDraft(NEW, write)
              go({ at: "new" })
            }}
          />
        </>
      )
    return (
      <>
        <Unverified view={view} />
        {gone ? <ListNote>That routine is no longer here.</ListNote> : null}
        <RoutineList
          routines={routines}
          saver={saver}
          now={now}
          unsaved={new Set(drafts.keys())}
          onSuggested={({ id }) => go({ at: "suggested", id })}
          onRoutine={(id) => go({ at: "one", id })}
          onNew={() => go({ at: "new" })}
        />
      </>
    )
  }

  return (
    <div
      ref={root}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-4 outline-none"
    >
      {body()}
    </div>
  )
}

/**
 * The owner's routines: the list, or the one that `params.routine` or `params.suggested` names.
 * It says no title of its own, because what holds it does.
 */
export default function RoutinesCard({ params, size }: ThingProps) {
  const { load, retry } = useRoutines()
  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-col",
        size === "full" && "mx-auto max-w-3xl"
      )}
    >
      {load.status === "ready" ? (
        <Ready params={params} routines={load.routines} />
      ) : (
        <RoutinesState load={load} onRetry={retry} />
      )}
    </div>
  )
}
