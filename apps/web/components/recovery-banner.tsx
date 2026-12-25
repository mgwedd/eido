"use client"

import * as React from "react"
import Link from "next/link"
import { ShieldAlert } from "lucide-react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { loadCredentialStatus } from "@/lib/auth/unlock"
import { RECOVERY_POLL_MS, recoveryPhase } from "@/lib/recovery"
import { thingHref } from "@/lib/things"

/** Tells a signed-in owner that someone started a recovery, with a link to cancel it. */
function RecoveryBanner({
  open,
}: {
  /** The Recovery card is what the owner is looking at, so the banner has nothing to add. */
  open: boolean
}) {
  const [pending, setPending] = React.useState(false)

  React.useEffect(() => {
    const controller = new AbortController()
    const check = async () => {
      const result = await loadCredentialStatus(controller.signal)
      if (controller.signal.aborted || !result.ok) return
      const recovery = result.status.recovery
      setPending(
        recovery !== undefined &&
          recoveryPhase(recovery, Date.now()) !== "expired"
      )
    }
    // Nobody sees the banner on a hidden page, so it is asked again the moment the page shows.
    const checkIfSeen = () => {
      if (document.visibilityState === "visible") void check()
    }
    void check()
    const timer = setInterval(checkIfSeen, RECOVERY_POLL_MS)
    document.addEventListener("visibilitychange", checkIfSeen)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", checkIfSeen)
      controller.abort()
    }
  }, [])

  if (!pending || open) return null
  return (
    <Alert
      role="alert"
      variant="destructive"
      className="rounded-none border-x-0 border-t-0"
    >
      <ShieldAlert aria-hidden />
      <AlertDescription>
        Someone started a passkey recovery.{" "}
        <Link href={thingHref("recovery")} className="font-medium underline">
          Review and cancel
        </Link>
      </AlertDescription>
    </Alert>
  )
}

export { RecoveryBanner }
