"use client"

import type * as React from "react"
import { cn } from "@eido/ui/lib/utils"
import { ProblemLine } from "@/components/trace-lines"
import { plain } from "@/lib/replies/plain"

/** Text from outside: never markup or a link, and its writing direction stays its own. */
export function Said({
  children,
  className,
}: {
  children: string
  className?: string
}) {
  return (
    <bdi
      className={cn("[overflow-wrap:anywhere] whitespace-pre-wrap", className)}
    >
      {plain(children)}
    </bdi>
  )
}

/** One line under what it is about; an alert when something did not happen. */
export function Note({
  alert = false,
  children,
}: {
  alert?: boolean
  children: React.ReactNode
}) {
  return alert ? (
    <ProblemLine>{children}</ProblemLine>
  ) : (
    <p role="status" className="text-sm text-muted-foreground">
      {children}
    </p>
  )
}
