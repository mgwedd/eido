"use client"

import { Unplug, WifiOff } from "lucide-react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { useBackendsDown, useReachability } from "@/components/reachability"
import type { BackendsDown } from "@/lib/backends"

/** What does not work while part of Eido is down. The rest of the page still does. */
const DOWN_TEXT: Readonly<Record<Exclude<BackendsDown, "none">, string>> = {
  core: "The part of Eido that reads your mail, calendar and files is not answering on the Mac. This page fills in when it does.",
  gate: "The part of Eido that holds your approvals is not answering on the Mac. This page fills in when it does.",
  both: "Eido is not answering on the Mac, though its pages still open. This page fills in when it does.",
}

function ConnectionBanner() {
  const reachability = useReachability()
  const down = useBackendsDown()

  return (
    <div role="status">
      {reachability === "unreachable" ? (
        <Alert role={undefined} className="rounded-none border-x-0 border-t-0">
          <WifiOff aria-hidden />
          <AlertDescription>
            Can&apos;t reach Eido. Check that Tailscale is connected.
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
