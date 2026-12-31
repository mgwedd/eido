"use client"

import * as React from "react"

import {
  validateGateEnrolmentCode,
  validateGateEnrolmentCodePrepared,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { useAdmin } from "@/components/admin-step-up"
import { prepareControl, submitControl } from "@/lib/admin/control"

type DevicesState =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "code"; code: string; expiresAt: string }
  | { status: "expired" }
  | { status: "refused" }
  /** Signed too late, so the gate wants it asked for again. */
  | { status: "late" }
  | { status: "error" }
  | { status: "unreachable" }

const ISSUE = { action: "enrolment_code.issue" } as const

/** "10:42": the expiry in the owner's own clock. */
function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  })
}

/** "4F7K9QX2MB3DH8RT" is shown as the gate sends it, "4F7K-9QX2-MB3D-H8RT". */
function CodePanel({
  code,
  expiresAt,
  onDone,
}: {
  code: string
  expiresAt: string
  onDone: () => void
}) {
  return (
    <>
      <div
        role="status"
        aria-label="Enrollment code"
        className="flex flex-col items-center gap-2 rounded-xl border p-4"
      >
        <span className="text-center font-mono text-2xl font-medium tracking-wider break-all">
          {code}
        </span>
        <span className="text-center text-sm text-muted-foreground">
          Shown once · expires{" "}
          <span className="tabular-nums">{clockTime(expiresAt)}</span> · enter
          it at <code className="font-mono">/enroll</code> on the new device
        </span>
      </div>
      <Button
        variant="outline"
        onClick={onDone}
        className="min-h-11 self-start"
      >
        Done
      </Button>
    </>
  )
}

/**
 * Issues one enrolment code under a signed ceremony. The code is dropped from state the moment it expires.
 */
function useEnrolmentCode(): {
  state: DevicesState
  issue: () => void
  done: () => void
} {
  const admin = useAdmin()
  const [state, setState] = React.useState<DevicesState>({ status: "idle" })
  const mounted = React.useRef(true)
  const sessionEnded = React.useRef(admin.sessionEnded)
  React.useEffect(() => {
    sessionEnded.current = admin.sessionEnded
  })

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const expiresAt = state.status === "code" ? state.expiresAt : undefined
  React.useEffect(() => {
    if (expiresAt === undefined) return
    const timer = setTimeout(
      () => setState({ status: "expired" }),
      Math.max(0, Date.parse(expiresAt) - Date.now())
    )
    return () => clearTimeout(timer)
  }, [expiresAt])

  const issue = React.useCallback(async () => {
    setState({ status: "signing" })
    const prepared = await prepareControl(
      {
        preparePath: "/admin/enrolment-codes/prepare",
        target: "enrolment_code",
        payload: ISSUE,
      },
      validateGateEnrolmentCodePrepared
    )
    if (!mounted.current) return
    if (prepared.kind !== "ok") {
      if (prepared.kind === "expired") {
        sessionEnded.current()
        setState({ status: "idle" })
        return
      }
      setState({
        status:
          prepared.kind === "unreachable"
            ? "unreachable"
            : prepared.kind === "refused" && prepared.status === 403
              ? "refused"
              : "error",
      })
      return
    }
    const outcome = await admin.signed(
      {
        action: "Get a code for a new device",
        fields: [["Lets", "One new device sign in and approve"]],
        payloadHash: prepared.value.payloadHash,
      },
      () =>
        submitControl(
          prepared.value,
          "/admin/enrolment-codes",
          validateGateEnrolmentCode
        )
    )
    if (!mounted.current) return
    switch (outcome.kind) {
      case "ok":
        setState({
          status: "code",
          code: outcome.value.code,
          expiresAt: outcome.value.expiresAt,
        })
        return
      case "expired":
        setState({ status: "idle" })
        return
      case "cancelled":
        setState({ status: "refused" })
        return
      case "unreachable":
        setState({ status: "unreachable" })
        return
      case "refused":
        setState({
          status:
            outcome.status === 403
              ? "refused"
              : outcome.code === "stale"
                ? "late"
                : "error",
        })
        return
      default:
        setState({ status: "error" })
    }
  }, [admin])

  return {
    state,
    issue: React.useCallback(() => void issue(), [issue]),
    done: React.useCallback(() => setState({ status: "idle" }), []),
  }
}

export { CodePanel, useEnrolmentCode }
export type { DevicesState }
