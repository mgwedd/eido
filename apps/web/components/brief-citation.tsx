"use client"

import * as React from "react"
import Link from "next/link"
import { buttonVariants } from "@eido/ui/components/button"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@eido/ui/components/hover-card"
import { cn } from "@eido/ui/lib/utils"
import { loadSourceNames } from "@/lib/queue/api"

/** The document behind a line, by name. It is asked for when the card opens, and the card says what the press does until then. */
function SourceName({ documentId }: { documentId: string }) {
  const [name, setName] = React.useState<string>()
  React.useEffect(() => {
    const controller = new AbortController()
    void loadSourceNames([documentId], controller.signal).then((result) => {
      if (!controller.signal.aborted && result.ok) setName(result.value[0])
    })
    return () => controller.abort()
  }, [documentId])
  return (
    <>
      {name === undefined ? null : (
        <p className="font-medium break-words">{name}</p>
      )}
      <p className="text-xs text-muted-foreground">
        Opens the passage this line comes from
      </p>
    </>
  )
}

/** A brief line's source in the sentence: the document's name on hover or focus, its passage on press. */
export function BriefCitation({
  number,
  text,
  documentId,
  href,
}: {
  number: number
  /** The line it stands behind, for its accessible name. */
  text: string
  documentId: string
  href: string
}) {
  return (
    <HoverCard>
      <HoverCardTrigger
        delay={100}
        closeDelay={100}
        render={<Link href={href} />}
        aria-label={`Source citation for: ${text}`}
        className={cn(
          buttonVariants({ variant: "secondary", size: "xs" }),
          // A small mark with room around it to press.
          "relative mx-0.5 h-5 px-1.5 align-baseline font-mono after:absolute after:-inset-3"
        )}
      >
        {number}
      </HoverCardTrigger>
      <HoverCardContent className="flex w-64 flex-col gap-1">
        <SourceName documentId={documentId} />
      </HoverCardContent>
    </HoverCard>
  )
}
