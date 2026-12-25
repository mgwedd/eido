"use client"

import { RefreshCw, Unplug, WifiOff } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { useBackendsDown, useReachability } from "@/components/reachability"
import type { BackendsDown } from "@/lib/backends"
import { updateRuns } from "@/lib/update/watch"

/** What does not work while part of Eido is down. The rest of the page still does. */
const DOWN_TEXT: Readonly<Record<Exclude<BackendsDown, "none">, string>> = {
  core: "Mail, calendar and files are not answering on the Mac. Still trying.",
  gate: "Approvals are not answering on the Mac. Still trying.",
  both: "eido is not answering on the Mac. Still trying.",
}

const subscribeNever = () => () => undefined

function ConnectionBanner() {
  const reachability = useReachability()
  const down = useBackendsDown()
  // eido stops for a moment during an update, which is no reason to look for a fault.
  const updating = React.useSyncExternalStore(
    subscribeNever,
    updateRuns,
    () => false
  )
  const away = reachability === "unreachable" || down !== "none"

  return (
    <div role="status">
      {away && updating ? (
        <Alert role={undefined} className="rounded-none border-x-0 border-t-0">
          <RefreshCw aria-hidden />
          <AlertDescription>
            eido is updating. This page comes back by itself.
          </AlertDescription>
        </Alert>
      ) : reachability === "unreachable" ? (
        <Alert role={undefined} className="rounded-none border-x-0 border-t-0">
          <WifiOff aria-hidden />
          <AlertDescription>
            Can&apos;t reach eido. Check that Tailscale is connected.
          </AlertDescription>
        </Alert>
      ) : down === "none" ? null : (
        <Alert role={undefined} className="rounded-none border-x-0 border-t-0">
          <Unplug aria-hidden />
          <AlertDescription>{DOWN_TEXT[down]}</AlertDescription>
        </Alert>
      )}
    </div>
  )
}

export { ConnectionBanner }
