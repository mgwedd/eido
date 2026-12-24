"use client"

import { KeyRound } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { CodePanel, useEnrolmentCode } from "@/components/admin-devices-view"
import { useAdmin } from "@/components/admin-step-up"
import { formatDateTime } from "@/lib/connectors"
import {
  isRevoked,
  revocable,
  revokePasskey,
  shortFingerprint,
  type Passkey,
} from "@/lib/settings"

/** Where one revoke stands. `refused` carries the line to show; `done` the key that went. */
type RevokeState =
  | { status: "idle" }
  | { status: "revoking"; fingerprint: string }
  | { status: "done"; fingerprint: string }
  | { status: "refused"; message: string }

const NOT_REACHED = "Not revoked: can't reach the gate on the host."
const NOT_ANSWERED =
  "Not revoked: the gate did not answer as expected. Nothing changed."

function badgeOf(passkey: Passkey): {
  label: string
  variant: "destructive" | "secondary" | "outline"
} {
  if (isRevoked(passkey)) return { label: "Revoked", variant: "destructive" }
  if (passkey.current) return { label: "This device", variant: "secondary" }
  return { label: "Active", variant: "outline" }
}

/** The line a refused revoke shows: the gate's own reason when it gave one. */
function refusalLine(message: string | undefined): string {
  return message === undefined ? NOT_ANSWERED : `Not revoked: ${message}.`
}

function PasskeyRow({
  passkey,
  canRevoke,
  busy,
  onRevoke,
}: {
  passkey: Passkey
  canRevoke: boolean
  busy: boolean
  onRevoke: () => void
}) {
  const badge = badgeOf(passkey)
  const short = shortFingerprint(passkey.fingerprint)
  return (
    <li className="flex min-h-11 items-center justify-between gap-3 py-2">
      <div className="flex min-w-0 flex-col">
        <span className="font-mono text-sm">{short}</span>
        <span className="text-xs text-muted-foreground">
          Created{" "}
          <time dateTime={passkey.createdAt}>
            {formatDateTime(passkey.createdAt)}
          </time>
          {passkey.revokedAt ? (
            <>
              {", revoked "}
              <time dateTime={passkey.revokedAt}>
                {formatDateTime(passkey.revokedAt)}
              </time>
            </>
          ) : null}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {passkey.kind === "device" ? (
          <Badge variant="outline">Device key</Badge>
        ) : null}
        <Badge variant={badge.variant}>{badge.label}</Badge>
        {canRevoke ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            aria-label={`Revoke ${passkey.kind === "device" ? "device key" : "passkey"} ${short}`}
            onClick={onRevoke}
            className="min-h-11"
          >
            Revoke
          </Button>
        ) : null}
      </div>
    </li>
  )
}

/** "Add a passkey": issues one enrolment code under a signed ceremony, as the Devices page does. */
function AddPasskey() {
  const { state, issue, done } = useEnrolmentCode()
  if (state.status === "code")
    return (
      <CodePanel code={state.code} expiresAt={state.expiresAt} onDone={done} />
    )
  const signing = state.status === "signing"
  const problem =
    state.status === "expired"
      ? "The code expired unused. Issue a new one."
      : state.status === "refused"
        ? "Not issued: the passkey signature was refused."
        : state.status === "unreachable"
          ? "Not issued: can't reach the gate on the host."
          : state.status === "error"
            ? "Could not issue a code: the gate did not answer. Nothing was issued."
            : null
  return (
    <>
      <Button
        variant="outline"
        disabled={signing}
        aria-busy={signing || undefined}
        onClick={issue}
        className="min-h-11 self-start"
      >
        {signing ? (
          "Waiting for your passkey…"
        ) : (
          <>
            <KeyRound aria-hidden />
            Add a passkey
          </>
        )}
      </Button>
      {problem === null ? null : (
        <Alert
          role="alert"
          variant={state.status === "expired" ? "default" : "destructive"}
        >
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      )}
    </>
  )
}

/**
 * The owner's passkeys and device keys, with a Revoke on each key the phone listener may revoke
 * (a tap: it only takes away), and "Add a passkey". Revoking the key that opened this session ends it.
 */
function PasskeyManager({ initial }: { initial: Passkey[] }) {
  const admin = useAdmin()
  const [passkeys, setPasskeys] = React.useState(initial)
  const [state, setState] = React.useState<RevokeState>({ status: "idle" })
  const mounted = React.useRef(true)
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const revoke = React.useCallback(
    async (passkey: Passkey) => {
      const { fingerprint } = passkey
      setState({ status: "revoking", fingerprint })
      const kind = passkey.kind === "device" ? "device key" : "passkey"
      const outcome = await admin.tapped(
        {
          action: `Revoke ${kind}`,
          fields: [
            ["Key", `${kind} ${shortFingerprint(fingerprint)}`],
            [
              "Effect",
              passkey.current
                ? "Signs you out on this device"
                : "It can no longer sign in or approve",
            ],
          ],
        },
        () => revokePasskey(fingerprint)
      )
      if (!mounted.current) return
      switch (outcome.kind) {
        case "ok":
          if (passkey.current) {
            // The gate ended this session with the key; sign in again with another.
            admin.sessionEnded()
            return
          }
          setPasskeys(outcome.value.passkeys)
          setState({ status: "done", fingerprint })
          return
        case "expired":
        case "cancelled":
          setState({ status: "idle" })
          return
        case "unreachable":
          setState({ status: "refused", message: NOT_REACHED })
          return
        case "refused":
          setState({
            status: "refused",
            message: refusalLine(outcome.message),
          })
          return
        default:
          setState({ status: "refused", message: NOT_ANSWERED })
      }
    },
    [admin]
  )

  const canAdd = passkeys.some((p) => !isRevoked(p) && p.kind !== "device")
  return (
    <>
      {passkeys.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No passkey is enrolled.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {passkeys.map((passkey) => (
            <PasskeyRow
              key={passkey.fingerprint}
              passkey={passkey}
              canRevoke={revocable(passkeys, passkey)}
              busy={state.status === "revoking"}
              onRevoke={() => void revoke(passkey)}
            />
          ))}
        </ul>
      )}
      {state.status === "done" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Revoked {shortFingerprint(state.fingerprint)}.
        </p>
      ) : null}
      {state.status === "refused" ? (
        <Alert role="alert" variant="destructive">
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      ) : null}
      {canAdd ? <AddPasskey /> : null}
    </>
  )
}

export { PasskeyManager }
