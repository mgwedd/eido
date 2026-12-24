"use client"

import * as React from "react"
import Link from "next/link"

import { Button, buttonVariants } from "@eido/ui/components/button"
import { Dot, ThingRow } from "@/components/things/marks"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import {
  browserPushDevice,
  forgetPushRegistration,
  pushStopped,
  type PushDevice,
} from "@/lib/push"
import { thingHref } from "@/lib/things"

/**
 * Says on My day that this device's alerts stopped by themselves: the phone or its push service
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
    <div className="flex flex-col">
      <ThingRow
        mark={<Dot mark="stopped" />}
        title={<p role="status">Alerts stopped on this device</p>}
        detail="Nothing here tells you when something waits for you."
      />
      <div className="flex flex-wrap items-center gap-2">
        <Link
          href={thingHref("look")}
          className={buttonVariants({
            variant: "outline",
            className: "min-h-11",
          })}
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
    </div>
  )
}
