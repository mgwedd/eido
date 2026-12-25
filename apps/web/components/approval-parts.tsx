import * as React from "react"
import { Brain, Fingerprint } from "lucide-react"
import { Skeleton } from "@eido/ui/components/skeleton"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import { shortHash } from "@/lib/approval/challenge"
import type { CardView } from "@/lib/queue/card"
import type { ChoiceSource } from "@/lib/queue/edit"
import { NO_TODOS, type ThingsTodos } from "@/lib/queue/todos"
import { loadChoices, type ChoiceLoad } from "@/lib/queue/edit-choices"

/** A calendar or list by name; its id when core cannot name it. */
function TargetName({ source, id }: { source: ChoiceSource; id: string }) {
  const [load, setLoad] = React.useState<ChoiceLoad>({ status: "loading" })
  React.useEffect(() => {
    const controller = new AbortController()
    void loadChoices({ source }, controller.signal).then((next) => {
      if (!controller.signal.aborted) setLoad(next)
    })
    return () => controller.abort()
  }, [source])
  if (load.status === "loading")
    return <Skeleton className="h-5 w-32" aria-label="Loading name" />
  const named =
    load.status === "ready"
      ? load.options.find((option) => option.value === id)?.label
      : undefined
  return named ? named : id
}

/** What Things calls the to-do behind an id; nothing when Things has no name for it. */
function TodoName({ name }: { name: string | undefined }) {
  if (!name) return null
  return (
    <span data-todo-name className="mt-1 block">
      <span className="font-medium">{name}</span>
      <span className="block text-xs text-muted-foreground">
        Its name in Things now · not part of what you sign
      </span>
    </span>
  )
}

/**
 * The payload the passkey signs, as labelled fields. The name of a to-do and a remark on a date
 * are not in it, and say so or stand apart.
 */
export function PayloadFields({
  fields,
  todos = NO_TODOS,
}: {
  fields: CardView["fields"]
  todos?: ThingsTodos
}) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
      {fields.map((field, index) => (
        <React.Fragment key={`${field.label}-${String(index)}`}>
          <dt className="text-muted-foreground">{field.label}</dt>
          <dd
            className={
              field.block
                ? "rounded-lg border p-3 break-words whitespace-pre-wrap"
                : "break-words"
            }
          >
            {field.source ? (
              <TargetName source={field.source} id={field.value} />
            ) : (
              field.value
            )}
            {field.todo ? (
              <TodoName name={todos.get(field.value)?.title} />
            ) : null}
            {field.remark ? (
              <span className="block text-xs text-status-warn">
                {field.remark}
              </span>
            ) : null}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

/**
 * Why it was proposed, set apart from the payload: the note is never what gets signed. The gate
 * writes the one on a remote assistant's proposal, and says there why the owner is asked.
 */
export function ModelNote({
  id,
  note,
  from,
}: {
  id: string
  note: string
  from?: "gate"
}) {
  return (
    <section aria-labelledby={id} className="border-t border-dashed pt-3">
      <Trace>
        <TraceCollapsible defaultOpen>
          <h3>
            <TraceCollapsibleTrigger className="min-h-11 md:pointer-fine:min-h-0">
              <TraceLine>
                <TraceIcon>
                  <Brain />
                </TraceIcon>
                <TraceTitle id={id}>
                  {from === "gate" ? "Note from Eido" : "Model's note"} · not
                  part of the action
                </TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
          </h3>
          <TraceCollapsibleContent>
            <p className="text-sm break-words whitespace-pre-wrap">{note}</p>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </Trace>
    </section>
  )
}

/** The hash of exactly what is approved, for who wants to compare it. */
export function PayloadHash({ hash }: { hash: string }) {
  return (
    <TraceCollapsible className="w-auto">
      <TraceCollapsibleTrigger className="min-h-11 text-xs">
        <TraceLine>
          <TraceIcon>
            <Fingerprint />
          </TraceIcon>
          <TraceTitle>Hash</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <code className="text-xs" title={hash}>
          {shortHash(hash)}
        </code>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}
