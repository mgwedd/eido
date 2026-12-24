"use client"

import * as React from "react"
import { loadCredentialStatus } from "@/lib/auth/unlock"

/** Whether the gate has a passkey for this device; undefined until it answers, and when it cannot. */
export function usePasskeyEnrolled(): boolean | undefined {
  const [enrolled, setEnrolled] = React.useState<boolean>()
  React.useEffect(() => {
    const controller = new AbortController()
    void loadCredentialStatus(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setEnrolled(result.ok ? result.status.enrolled : undefined)
    })
    return () => controller.abort()
  }, [])
  return enrolled
}
