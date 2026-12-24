"use client"

import * as React from "react"
import { Library } from "lucide-react"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"

import { loadSourceNames } from "@/lib/queue/api"

/**
 * The "Context used" list of an approval card: the names of the documents the intent was built from.
 * While the names load, and when core cannot answer or knows none of them, it shows the count.
 */
export function QueueContextUsed({
  documentIds,
}: {
  documentIds: readonly string[]
}) {
  const [names, setNames] = React.useState<string[]>([])
  const key = documentIds.join(",")

  React.useEffect(() => {
    if (key === "") return
    const controller = new AbortController()
    void loadSourceNames(key.split(","), controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setNames(result.ok ? result.value : [])
    })
    return () => controller.abort()
  }, [key])

  if (documentIds.length === 0) return null
  const line = (text: string) => (
    <TraceLine>
      <TraceIcon>
        <Library />
      </TraceIcon>
      <TraceTitle>{text}</TraceTitle>
    </TraceLine>
  )
  if (names.length === 0)
    return (
      <Trace>
        {line(`Context used · ${documentIds.length} linked sources`)}
      </Trace>
    )
  return (
    <Trace>
      <TraceCollapsible defaultOpen>
        <TraceCollapsibleTrigger className="min-h-11 md:pointer-fine:min-h-0">
          {line(`Context used · ${names.length} sources`)}
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <ul className="flex flex-col gap-1 text-sm text-foreground">
            {names.map((name, index) => (
              <li key={`${name}-${String(index)}`} className="break-words">
                {name}
              </li>
            ))}
          </ul>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
}
