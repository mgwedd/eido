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
import { RoutineOne, type Draft } from "@/components/routines/routine-one"
import { RoutinesState, Unverified } from "@/components/routines/routines-state"
import {
  useRoutineSave,
  type RoutineSaver,
} from "@/components/routines/use-routine-save"
import {
  useThingTitle,
  useUnsavedWork,
  type ThingProps,
} from "@/components/things/context"
import { useNow } from "@/hooks/use-now"
import { useRoutines, type Routines } from "@/hooks/use-routines"
import { momentInWords } from "@/lib/routines/dates"
import { carriedOver, same } from "@/lib/routines/edit"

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
      {suggestion.filledIn === undefined ? null : (
        <p className="text-sm wrap-anywhere">{suggestion.filledIn}</p>
      )}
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
  const [drafts, setDrafts] = React.useState<ReadonlyMap<string, Draft>>(
    new Map()
  )
  /** The link was to one that is no longer there, which the list says until the owner moves on. */
  const [gone, setGone] = React.useState(
    at.at === "list" && Object.keys(params).length > 0
  )
  const root = React.useRef<HTMLDivElement>(null)
  const { view } = routines

  const setDraft = (id: string, draft: Draft | undefined) =>
    setDrafts((current) => {
      const next = new Map(current)
      if (draft === undefined) next.delete(id)
      else next.set(id, draft)
      return next
    })
  const heldAs = (id: string) =>
    view.routines.find(({ routine }) => routine.id === id)
  /** What the owner wrote, over the routine as it is now; one that says what is in force is none. */
  const draftOf = (id: string): Draft | undefined => {
    const draft = drafts.get(id)
    const now = heldAs(id)?.routine
    if (draft === undefined || now === undefined) return draft
    const change = carriedOver(draft, now)
    return same(change.routine, now) ? undefined : { ...draft, ...change }
  }
  useUnsavedWork([...drafts.keys()].some((id) => draftOf(id) !== undefined))
  // A suggestion that was turned on elsewhere is a routine like any other.
  const held = "id" in at ? heldAs(at.id) : undefined
  const suggestion =
    at.at === "suggested"
      ? view.suggested.find(({ id }) => id === at.id)
      : undefined
  const key = at.at === "list" ? undefined : at.at === "new" ? NEW : at.id
  const draft = key === undefined ? undefined : draftOf(key)
  /** Back to the list, when what was open is there no more. */
  const leave = (without: boolean) => {
    setGone(without)
    setAt({ at: "list" })
  }
  const lost = "id" in at && held === undefined && suggestion === undefined
  if (lost && draft === undefined) leave(true)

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
  }, [at, lost])

  const go = (to: View) => {
    saver.say(null)
    setGone(false)
    setFrom("id" in at ? at.id : undefined)
    setAt(to)
  }
  useThingTitle(
    // The name as the owner is writing it, while there is one.
    (held && draft?.routine.name.trim()) ||
      held?.routine.name ||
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
          onDraft={(next) => setDraft(held.routine.id, next)}
          onDeleted={() => {
            setDraft(held.routine.id, undefined)
            leave(false)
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
          onDraft={(next) =>
            setDraft(suggestion.id, { ...next, from: suggestion.routine })
          }
          onSaved={() => shown(suggestion.id, suggestion.id)}
          onDeclined={() => {
            setDraft(suggestion.id, undefined)
            leave(false)
            saver.say({ role: "status", text: "Turned down." })
          }}
        />
      )
    if (key !== undefined && draft !== undefined)
      return (
        <UnsavedRoutine
          write={draft}
          routines={routines}
          saver={saver}
          now={now}
          // One that had an id keeps it.
          {...(lost ? { finish: (made) => made } : {})}
          onWrite={(next) => setDraft(key, { ...next, from: draft.from })}
          onSaved={({ id }) => shown(id, key)}
          aside={
            <Button
              variant="outline"
              className="min-h-11"
              disabled={saver.busy}
              onClick={() => {
                setDraft(key, undefined)
                go(at.at === "new" ? { at: "new" } : { at: "list" })
              }}
            >
              Discard
            </Button>
          }
        >
          {back}
          <Unverified view={view} />
          {lost && view.verified ? (
            <ListNote>
              This routine was removed somewhere else. Turn it on to have it
              back.
            </ListNote>
          ) : null}
        </UnsavedRoutine>
      )
    if (at.at === "new")
      return (
        <>
          {back}
          <RoutineSentenceForm
            onStart={(write) => {
              setDraft(NEW, { ...write, from: write.routine })
              go({ at: "new" })
            }}
          />
        </>
      )
    return (
      <>
        <Unverified view={view} />
        {gone && !said ? (
          <ListNote>That routine is no longer here.</ListNote>
        ) : null}
        <RoutineList
          routines={routines}
          saver={saver}
          now={now}
          unsaved={(id) => draftOf(id) !== undefined}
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
