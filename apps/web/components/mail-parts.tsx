"use client"

import * as React from "react"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card } from "@eido/ui/components/card"
import { cn } from "@eido/ui/lib/utils"
import { expiredUnlockUrl } from "@/lib/auth/unlock"

/** What a signing control needs to know about this device. */
export interface Signing {
  offline: boolean
  /** False only when the gate says this device has no passkey. */
  enrolled: boolean | undefined
}

/** Touch height on a phone, the design's compact height beside a pointer. */
export const ACTION = "min-h-11 px-3.5 md:min-h-9"

export function WarnBadge({ children }: { children: React.ReactNode }) {
  return (
    <Badge className="border-approval-border bg-approval text-approval-foreground">
      {children}
    </Badge>
  )
}

/** One bordered block of the detail pane. */
export function MailCard({
  className,
  children,
  ...props
}: React.ComponentProps<typeof Card>) {
  return (
    <Card
      className={cn(
        "mt-3.5 gap-0 rounded-xl px-4 py-3.5 shadow-none",
        className
      )}
      {...props}
    >
      {children}
    </Card>
  )
}

export function CardLabel({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="mb-1 text-xs font-semibold text-muted-foreground">
      {children}
    </h2>
  )
}

export function FailedLine({
  children,
  onRetry,
}: {
  children: React.ReactNode
  onRetry: () => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm text-destructive">
        {children}
      </p>
      <Button variant="outline" size="sm" className={ACTION} onClick={onRetry}>
        Retry
      </Button>
    </div>
  )
}

/** The session ended: unlock, then come back to this address. */
export function unlockAgain(): void {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}
