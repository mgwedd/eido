import type * as React from "react"

import { Card } from "@eido/ui/components/card"
import { cn } from "@eido/ui/lib/utils"

/** A card for use inside a card: a part with a line above it and no box of its own. */
export function FlatCard({
  className,
  ...props
}: React.ComponentProps<typeof Card>) {
  return (
    <Card
      {...props}
      className={cn(
        "gap-3 overflow-visible rounded-none bg-transparent py-0 shadow-none ring-0 not-first:border-t not-first:pt-4 dark:ring-0 [&>*]:px-0",
        className
      )}
    />
  )
}
