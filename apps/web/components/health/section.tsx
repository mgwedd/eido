import { ChevronDown } from "lucide-react"
import type * as React from "react"

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Bullet } from "@/components/setup/marks"
import type { Mark } from "@/components/things/marks"

/** The arrow of a row that opens; its trigger is `group/row`. */
export const CHEVRON =
  "size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open/row:rotate-180 motion-reduce:transition-none"

/** A quiet section that opens. */
export function Section({
  title,
  mark,
  open = false,
  children,
}: {
  title: string
  mark: Mark
  open?: boolean
  children: React.ReactNode
}) {
  return (
    <Collapsible defaultOpen={open} className="border-t pt-1">
      <CollapsibleTrigger className="group/row flex min-h-11 w-full items-center gap-2.5 rounded-lg text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <Bullet mark={mark} />
        <span className="min-w-0 flex-1">{title}</span>
        <ChevronDown aria-hidden className={CHEVRON} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="pb-2 pl-6">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}
