import { ChevronDown } from "lucide-react"
import type * as React from "react"

import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"

/** What not everyone needs to see, one press away. */
function Fold({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            className="group/fold -mx-3 h-auto min-h-11 max-w-none shrink px-3 py-2 text-left whitespace-normal text-muted-foreground"
          />
        }
      >
        <ChevronDown
          aria-hidden
          className="transition-transform group-data-panel-open/fold:rotate-180 motion-reduce:transition-none"
        />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  )
}

export { Fold }
