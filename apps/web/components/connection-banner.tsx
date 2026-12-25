"use client"

import { RefreshCw, Unplug, WifiOff } from "lucide-react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  useBackendsDown,
  useNewerBuild,
  useReachability,
} from "@/components/reachability"
import type { BackendsDown } from "@/lib/backends"

/** What does not work while part of Eido is down. The rest of the page still does. */
const DOWN_TEXT: Readonly<Record<Exclude<BackendsDown, "none">, string>> = {
  core: "Mail, calendar and files are not answering on the Mac. Still trying.",
  gate: "Approvals are not answering on the Mac. Still trying.",
  both: "eido is not answering on the Mac. Still trying.",
}

function ConnectionBanner() {
  const reachability = useReachability()
  const down = useBackendsDown()
  const updated = useNewerBuild() !== null

  return (
    <div role="status">
      {reachability === "unreachable" ? (
        <Alert role={undefined} className="rounded-none border-x-0 border-t-0">
          <WifiOff aria-hidden />
          <AlertDescription>
            Can&apos;t reach eido. Check that Tailscale is connected.
          </AlertDescription>
        </Alert>
      ) : down === "none" ? (
        updated ? (
          <Alert
            role={undefined}
            className="items-center rounded-none border-x-0 border-t-0"
          >
            <RefreshCw aria-hidden />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-x-3">
              eido was updated.
              <Button
                variant="outline"
                className="min-h-11"
                onClick={() => window.location.reload()}
              >
                Reload
              </Button>
            </AlertDescription>
          </Alert>
        ) : null
      ) : (
        <Alert role={undefined} className="rounded-none border-x-0 border-t-0">
          <Unplug aria-hidden />
          <AlertDescription>{DOWN_TEXT[down]}</AlertDescription>
        </Alert>
      )}
    </div>
  )
}

export { ConnectionBanner }
