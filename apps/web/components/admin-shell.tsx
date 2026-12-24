"use client"

import { RefreshCw, ServerOff } from "lucide-react"

import { Alert, AlertAction, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"

/**
 * The gate is not answering at all: a card that needs it shows this in place of its content. The
 * alert is the message alone, so Retry is not read as part of it.
 */
export function AdminUnreachable({ onRetry }: { onRetry: () => void }) {
  return (
    <Alert role="none">
      <ServerOff aria-hidden />
      <AlertDescription role="alert">
        Can&apos;t reach the gate on the host.
      </AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" onClick={onRetry}>
          <RefreshCw aria-hidden />
          Retry
        </Button>
      </AlertAction>
    </Alert>
  )
}

/** A card's own read failed: its message, with Retry. */
export function AdminError({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  return (
    <Alert role="none" variant="destructive">
      <AlertDescription role="alert">{message}</AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" onClick={onRetry}>
          <RefreshCw aria-hidden />
          Retry
        </Button>
      </AlertAction>
    </Alert>
  )
}
