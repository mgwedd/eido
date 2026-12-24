"use client"

import * as React from "react"
import Link from "next/link"
import { BellOff } from "lucide-react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import {
  browserPushDevice,
  forgetPushRegistration,
  pushStopped,
  type PushDevice,
} from "@/lib/push"

/**
 * Says on Today that this device's alerts stopped by themselves: the phone or its push service
 * dropped the subscription, after which nothing tells the owner that something waits.
 */
export function AlertsStoppedLine({ device }: { device?: PushDevice }) {
  const [push] = React.useState(() => device ?? browserPushDevice())
  const [stopped, setStopped] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    let live = true
    void pushStopped(push).then((next) => {
      if (live && next !== null) setStopped(next)
    })
    return () => {
      live = false
    }
  }, [push, attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1))

  if (!stopped) return null
  return (
    <Alert role={undefined}>
      <BellOff aria-hidden />
      <AlertDescription>
        <p role="status">
          Alerts stopped on this device, so nothing here tells you when
          something waits for you.
        </p>
        <div className="flex flex-wrap items-center gap-x-4">
          <Link
            href="/settings#notifications"
            className="inline-flex min-h-11 items-center underline"
          >
            Turn alerts on again
          </Link>
          <Button
            variant="ghost"
            className="min-h-11"
            onClick={() => {
              forgetPushRegistration()
              setStopped(false)
            }}
          >
            Leave them off
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}
