"use client"

import type * as React from "react"
import { cn } from "@eido/ui/lib/utils"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { plain } from "@/lib/replies/plain"

/** The session ended: sign in again and come back to this address. */
export function goToUnlock() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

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
  return (
    <p
      role={alert ? "alert" : "status"}
      className={cn(
        "text-sm",
        alert ? "text-destructive" : "text-muted-foreground"
      )}
    >
      {children}
    </p>
  )
}
