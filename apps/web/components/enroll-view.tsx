"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Loader2 } from "lucide-react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { Input } from "@eido/ui/components/input"
import { Label } from "@eido/ui/components/label"
import { enrol, loadPasskeyCreatedAt } from "@/lib/enrol"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { RecoveryKeyCard } from "@/components/recovery-key-card"
import { TerminalCommand } from "@/components/setup/terminal-command"
import { passkeysSupported } from "@/lib/auth/passkey"
import { checkEnvironment, loadCredentialStatus } from "@/lib/auth/unlock"
import type { Environment } from "@/lib/auth/unlock"
import { recoveryKeySaved } from "@/lib/setup/recovery-step"

type EnrollState =
  | { status: "checking" }
  | { status: "ready" }
  | { status: "enrolling" }
  | { status: "enrolled"; createdAt: string | null; signedIn: boolean }
  | { status: "cancelled" }
  | { status: "rejected"; message: string; needsCode?: true }
  | { status: "offline" }
  | { status: "check-failed"; offline: boolean }
  | { status: "wrong-origin" }
  | { status: "unsupported" }

const MESSAGES = {
  offline: "Can't reach eido. Check that Tailscale is connected.",
  "wrong-origin":
    "Open eido at its Tailscale address. The passkey works only there.",
  unsupported:
    "This browser can't create passkeys. Use Safari on iOS 17 or later, or a current desktop browser.",
} as const

function alertMessage(
  state: EnrollState,
  copy: ReturnType<typeof authenticatorCopy>
): string | null {
  switch (state.status) {
    case "cancelled":
      return `${copy.subject} was cancelled. Nothing was saved.`
    case "offline":
    case "wrong-origin":
    case "unsupported":
      return MESSAGES[state.status]
    case "rejected":
      return state.message
    case "check-failed":
      return state.offline ? MESSAGES.offline : "Couldn't check this device."
    default:
      return null
  }
}

function progressMessage(
  state: EnrollState,
  copy: ReturnType<typeof authenticatorCopy>
): string {
  switch (state.status) {
    case "checking":
      return "Checking this device…"
    case "enrolling":
      return `Waiting for ${copy.waitingFor}…`
    case "enrolled":
      return "This device can now approve actions."
    default:
      return ""
  }
}

function EnrollCard({
  state,
  host,
  code,
  next,
  onCodeChange,
  onEnrol,
  onRetry,
}: {
  state: EnrollState
  host: string | null
  code: string
  next: string
  onCodeChange: (code: string) => void
  onEnrol: () => void
  onRetry: () => void
}) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const error = alertMessage(state, copy)
  const progress = progressMessage(state, copy)
  const enrolling = state.status === "enrolling"
  const showForm =
    state.status === "ready" ||
    enrolling ||
    state.status === "cancelled" ||
    state.status === "rejected" ||
    state.status === "offline"

  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 p-4">
      <p className="text-sm font-semibold tracking-wide">eido</p>
      <Card className="w-full max-w-sm">
        <CardContent className="flex flex-col gap-5">
          <header className="flex flex-col gap-1.5">
            <h1 className="text-xl font-semibold tracking-tight">
              Set up this device
            </h1>
            {state.status === "enrolled" ? null : (
              <p className="text-sm text-muted-foreground">
                It will approve actions with {copy.signWith}.
              </p>
            )}
          </header>

          <div role="status" className="flex items-center gap-2 text-sm">
            {progress !== "" ? (
              <>
                {state.status === "enrolled" ? null : (
                  <Loader2
                    aria-hidden
                    className="size-4 animate-spin text-muted-foreground"
                  />
                )}
                <span>{progress}</span>
              </>
            ) : null}
          </div>

          {error !== null ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          {state.status === "rejected" && state.needsCode === true ? (
            <TerminalCommand
              label="Make a new code"
              command="pnpm stack:gate enrol-code"
            />
          ) : null}

          {state.status === "enrolled" ? (
            <>
              {state.createdAt !== null ? (
                <p className="text-sm text-muted-foreground">
                  Passkey created{" "}
                  {new Date(state.createdAt).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </p>
              ) : null}
              <Link
                href={
                  state.signedIn
                    ? next
                    : `/unlock?next=${encodeURIComponent(next)}`
                }
                className={buttonVariants({ size: "lg" }) + " h-12 rounded-xl"}
              >
                {state.signedIn ? "Continue" : copy.unlockWith}
              </Link>
            </>
          ) : null}

          {state.status === "check-failed" ? (
            <Button size="lg" onClick={onRetry} className="h-12 rounded-xl">
              Retry
            </Button>
          ) : null}

          {showForm ? (
            <form
              className="flex flex-col gap-5"
              onSubmit={(event) => {
                event.preventDefault()
                if (!enrolling && code.trim() !== "") onEnrol()
              }}
            >
              <div className="flex flex-col gap-2">
                <Label htmlFor="enroll-code">One-time code</Label>
                <Input
                  id="enroll-code"
                  aria-describedby="enroll-code-from"
                  value={code}
                  onChange={(event) => onCodeChange(event.target.value)}
                  disabled={enrolling}
                  autoComplete="off"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  className="h-12 rounded-xl font-mono text-base tracking-widest"
                />
                <p
                  id="enroll-code-from"
                  className="text-xs text-muted-foreground"
                >
                  Make it on the Mac, or on a device you already use. It works
                  once, for 10 minutes.
                </p>
              </div>

              <ConfirmButton
                type="submit"
                strength="passkey"
                action="Create"
                label="Create passkey"
                size="lg"
                busy={enrolling}
                disabled={code.trim() === ""}
                className="h-12 rounded-xl"
              />
            </form>
          ) : null}

          {host !== null && state.status !== "enrolled" ? (
            <p className="text-xs text-muted-foreground">
              The passkey works only at{" "}
              <span className="font-mono break-all text-foreground">
                {host}
              </span>
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}

const subscribeNever = () => () => undefined
const readEnvironment = (): Environment =>
  checkEnvironment(window.location.hostname, passkeysSupported("create"))
const readHost = () => window.location.hostname

function EnrollView({ next }: { next: string }) {
  const router = useRouter()
  const environment = React.useSyncExternalStore(
    subscribeNever,
    readEnvironment,
    () => null
  )
  const host = React.useSyncExternalStore(subscribeNever, readHost, () => null)
  const [state, setState] = React.useState<EnrollState>({ status: "checking" })
  const [attempt, setAttempt] = React.useState(0)
  const [code, setCode] = React.useState("")
  // The recovery key from the first enrollment lives here and nowhere else; Continue drops it.
  const [recoveryKey, setRecoveryKey] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (environment !== "ok") return
    const controller = new AbortController()
    void (async () => {
      const result = await loadCredentialStatus(controller.signal)
      if (controller.signal.aborted) return
      if (!result.ok) {
        setState({
          status: "check-failed",
          offline: result.reason === "offline",
        })
        return
      }
      if (!result.status.enrolled) {
        setState({ status: "ready" })
        return
      }
      const signedIn = result.status.sessionExpiresAt !== null
      const createdAt = signedIn
        ? await loadPasskeyCreatedAt(controller.signal)
        : null
      if (controller.signal.aborted) return
      setState({ status: "enrolled", createdAt, signedIn })
    })()
    return () => controller.abort()
  }, [environment, attempt])

  const retry = React.useCallback(() => {
    setState({ status: "checking" })
    setAttempt((n) => n + 1)
  }, [])

  const run = React.useCallback(async () => {
    setState({ status: "enrolling" })
    const result = await enrol(code, window.location.hostname)
    if (result.ok) {
      setCode("")
      if (result.recoveryKey === undefined) router.replace(next)
      else setRecoveryKey(result.recoveryKey)
    } else if (result.reason === "rejected") {
      setState({
        status: "rejected",
        message: result.message,
        ...(result.needsCode === undefined ? {} : { needsCode: true }),
      })
    } else {
      setState({ status: result.reason })
    }
  }, [code, next, router])

  if (recoveryKey !== null) {
    return (
      <RecoveryKeyCard
        recoveryKey={recoveryKey}
        onContinue={() => {
          void recoveryKeySaved().then(() => {
            setRecoveryKey(null)
            router.replace(next)
          })
        }}
      />
    )
  }

  const shown: EnrollState =
    environment === "wrong-origin" || environment === "unsupported"
      ? { status: environment }
      : state

  return (
    <EnrollCard
      state={shown}
      host={host}
      code={code}
      next={next}
      onCodeChange={setCode}
      onEnrol={() => void run()}
      onRetry={retry}
    />
  )
}

export { EnrollCard, EnrollView }
export type { EnrollState }
