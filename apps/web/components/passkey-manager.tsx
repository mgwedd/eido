"use client"

import { Plus } from "lucide-react"
import * as React from "react"

import {
  validateGatePasskeyList,
  validateGatePasskeyRevokePrepared,
} from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { CodePanel, useEnrolmentCode } from "@/components/admin-devices-view"
import { useAdmin } from "@/components/admin-step-up"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { prepareControl, submitControl } from "@/lib/admin/control"
import {
  isRevoked,
  revocable,
  revokePayload,
  shortFingerprint,
  type Passkey,
} from "@/lib/settings"

/** Where one revoke stands. `refused` carries the line to show; `done` the key that went. */
type RevokeState =
  | { status: "idle" }
  | { status: "signing"; fingerprint: string }
  | { status: "done"; fingerprint: string }
  | { status: "refused"; message: string }

const REVOKE_TARGET = "credential"

const NOT_REACHED = "Not revoked: can't reach the gate on the host."
const NOT_SIGNED = "Not revoked: the passkey signature was refused."
const NOT_ANSWERED =
  "Not revoked: the gate did not answer as expected. Nothing changed."

/** "Oct 2, 2026", in the owner's own locale. */
export const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" })

/** What the owner calls a key: this browser, the iPhone app, or a passkey somewhere else. */
function nameOf(passkey: Passkey): string {
  if (passkey.current) return "This device"
  return passkey.kind === "device" ? "iPhone app" : "Passkey"
}

/** The line a refused revoke shows: the gate's own reason when it gave one. */
function refusalLine(status: number, message: string | undefined): string {
  if (status === 403) return NOT_SIGNED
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
  const short = shortFingerprint(passkey.fingerprint)
  const revoked = isRevoked(passkey)
  return (
    <li>
      <ThingRow
        mark={<Dot mark={revoked ? "past" : "so"} />}
        title={nameOf(passkey)}
        detail={
          <>
            {revoked ? "Revoked " : "Added "}
            <time dateTime={passkey.revokedAt ?? passkey.createdAt}>
              {day(passkey.revokedAt ?? passkey.createdAt)}
            </time>
            , key <span className="font-mono">{short}</span>
          </>
        }
      >
        {canRevoke ? (
          <Button
            variant="outline"
            disabled={busy}
            aria-label={`Revoke ${passkey.kind === "device" ? "device key" : "passkey"} ${short}`}
            onClick={onRevoke}
            className="min-h-11"
          >
            Revoke
          </Button>
        ) : null}
      </ThingRow>
    </li>
  )
}

/** "Add a device": issues one enrolment code under a signed ceremony. */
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
            <Plus aria-hidden />
            Add a device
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
 * The owner's passkeys and device keys, with a signed Revoke on each key the phone listener may
 * revoke, and "Add a device". Revoking the key that opened this session ends it.
 */
function PasskeyManager({
  passkeys,
  shown = passkeys,
  onPasskeys: setPasskeys,
}: {
  passkeys: Passkey[]
  /** The ones to list, when not all: which key may go still depends on every key. */
  shown?: Passkey[]
  onPasskeys: (passkeys: Passkey[]) => void
}) {
  const admin = useAdmin()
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
      setState({ status: "signing", fingerprint })
      const prepared = await prepareControl(
        {
          preparePath: "/passkeys/revoke/prepare",
          prepareBody: { fingerprint },
          target: REVOKE_TARGET,
          payload: revokePayload(fingerprint),
        },
        validateGatePasskeyRevokePrepared
      )
      if (!mounted.current) return
      if (prepared.kind !== "ok") {
        if (prepared.kind === "expired") {
          admin.sessionEnded()
          setState({ status: "idle" })
          return
        }
        setState({
          status: "refused",
          message:
            prepared.kind === "unreachable"
              ? NOT_REACHED
              : prepared.kind === "refused"
                ? refusalLine(prepared.status, prepared.message)
                : NOT_ANSWERED,
        })
        return
      }
      const kind = passkey.kind === "device" ? "device key" : "passkey"
      const outcome = await admin.signed(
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
          payloadHash: prepared.value.payloadHash,
        },
        () =>
          submitControl(
            prepared.value,
            "/passkeys/revoke",
            validateGatePasskeyList,
            () => ({ fingerprint })
          )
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
            message: refusalLine(outcome.status, outcome.message),
          })
          return
        default:
          setState({ status: "refused", message: NOT_ANSWERED })
      }
    },
    [admin, setPasskeys]
  )

  const signing = state.status === "signing"
  const canAdd = passkeys.some((p) => !isRevoked(p) && p.kind !== "device")
  return (
    <>
      {passkeys.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No passkey is enrolled.
        </p>
      ) : (
        <ThingRows aria-label="Passkeys">
          {shown.map((passkey) => (
            <PasskeyRow
              key={passkey.fingerprint}
              passkey={passkey}
              canRevoke={revocable(passkeys, passkey)}
              busy={signing}
              onRevoke={() => void revoke(passkey)}
            />
          ))}
        </ThingRows>
      )}
      {signing ? (
        <p role="status" className="sr-only">
          Waiting for your passkey…
        </p>
      ) : null}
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
