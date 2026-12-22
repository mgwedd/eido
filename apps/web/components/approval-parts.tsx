import * as React from "react"
import { Brain } from "lucide-react"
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
import type { CardView } from "@/lib/queue/card"
import type { ChoiceSource } from "@/lib/queue/edit"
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

/** The payload the passkey signs, as labelled fields. Nothing else on the card is part of the action. */
export function PayloadFields({ fields }: { fields: CardView["fields"] }) {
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
          </dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

/** Why the model proposed it, set apart from the payload: text the model wrote is never what gets signed. */
export function ModelNote({ id, note }: { id: string; note: string }) {
  return (
    <section aria-labelledby={id} className="border-t border-dashed pt-3">
      <Trace>
        <TraceCollapsible defaultOpen>
          <h3>
            <TraceCollapsibleTrigger className="min-h-11 md:min-h-0">
              <TraceLine>
                <TraceIcon>
                  <Brain />
                </TraceIcon>
                <TraceTitle id={id}>
                  Model&apos;s note · not part of the action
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
