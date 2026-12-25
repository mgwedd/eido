"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Loader2 } from "lucide-react"

import { Button, buttonVariants } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { cn } from "@eido/ui/lib/utils"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { ProblemLine } from "@/components/trace-lines"
import { passkeysSupported } from "@/lib/auth/passkey"
import { enrolUrl } from "@/lib/enrol"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import {
  checkEnvironment,
  loadCredentialStatus,
  unlock,
  type Environment,
} from "@/lib/auth/unlock"
import { clearUserCaches } from "@/lib/clear-user-caches"

type UnlockState =
  | { status: "checking" }
  | { status: "not-enrolled" }
  | { status: "revoked" }
  | { status: "check-failed"; offline: boolean }
  | { status: "ready" }
  | { status: "expired" }
  | { status: "waiting" }
  | { status: "cancelled" }
  | { status: "rejected"; message: string }
  | { status: "offline" }
  | { status: "wrong-origin" }
  | { status: "unsupported" }

const CHECKING = "Checking this device…"

const MESSAGES = {
  "not-enrolled": "This device has no passkey yet.",
  revoked: "This passkey was revoked. Set up this device again from the Mac.",
  offline: "Can't reach eido. Check that Tailscale is connected.",
  "wrong-origin": "Open eido at its Tailscale address to unlock.",
  unsupported: "This browser can't use passkeys.",
} as const

function alertMessage(
  state: UnlockState,
  copy: ReturnType<typeof authenticatorCopy>
): string | null {
  switch (state.status) {
    case "cancelled":
      return `${copy.subject} was cancelled.`
    case "not-enrolled":
    case "revoked":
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

function UnlockCard({
  state,
  host,
  next = "/",
  onUnlock,
  onRetry,
}: {
  state: UnlockState
  host: string | null
  next?: string
  onUnlock: () => void
  onRetry: () => void
}) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const error = alertMessage(state, copy)
  const canUnlock =
    state.status === "ready" ||
    state.status === "expired" ||
    state.status === "cancelled" ||
    state.status === "rejected" ||
    state.status === "offline"
  const checking = state.status === "checking"
  const waiting = state.status === "waiting"
  const expired = state.status === "expired"
  const progress = checking
    ? CHECKING
    : waiting
      ? `Waiting for ${copy.waitingFor}…`
      : expired
        ? "Your session expired. Unlock to continue."
        : ""

  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 p-4">
      <p className="text-sm font-semibold tracking-wide">eido</p>
      <Card className="w-full max-w-sm">
        <CardContent className="flex flex-col gap-5">
          <header className="flex flex-col gap-1.5">
            <h1 className="text-xl font-semibold tracking-tight">
              Unlock eido
            </h1>
            {/* What the passkey is used on: an installed app shows no address bar. Known only in the
                browser, so the page from the server holds its line open. */}
            <p className="min-h-5 font-mono text-sm break-all text-muted-foreground">
              {host}
            </p>
          </header>

          {/* The button shows what it waits for; this line only reads it out. */}
          <p role="status" className={expired ? "text-sm" : "sr-only"}>
            {progress}
          </p>

          {error !== null ? <ProblemLine>{error}</ProblemLine> : null}

          {state.status === "check-failed" ? (
            <Button
              variant="outline"
              size="lg"
              onClick={onRetry}
              className="h-12 rounded-xl"
            >
              Retry
            </Button>
          ) : null}

          {state.status === "not-enrolled" ? (
            <Link
              href={enrolUrl(next)}
              className={`${buttonVariants({ size: "lg" })} h-12 rounded-xl`}
            >
              Set up this device
            </Link>
          ) : null}

          {canUnlock || checking || waiting ? (
            <div className="flex flex-col gap-2">
              {checking ? (
                <Button size="lg" disabled className="h-12 rounded-xl">
                  <Loader2 aria-hidden className="motion-safe:animate-spin" />
                  {CHECKING}
                </Button>
              ) : (
                <ConfirmButton
                  strength="passkey"
                  action="Unlock"
                  size="lg"
                  onConfirm={onUnlock}
                  busy={waiting}
                  className="h-12 rounded-xl"
                />
              )}
              {/* It keeps its place while it cannot be pressed, so the button above never moves. */}
              <Link
                href="/recover"
                className={cn(
                  buttonVariants({ variant: "ghost", size: "lg" }),
                  "min-h-11 text-muted-foreground",
                  !canUnlock && "invisible"
                )}
              >
                Lost your passkey?
              </Link>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}

const subscribeNever = () => () => undefined
const readEnvironment = (): Environment =>
  checkEnvironment(window.location.hostname, passkeysSupported("get"))
const readHost = () => window.location.hostname

function UnlockView({
  next,
  expired = false,
}: {
  next: string
  expired?: boolean
}) {
  const router = useRouter()
  const environment = React.useSyncExternalStore(
    subscribeNever,
    readEnvironment,
    () => null
  )
  const host = React.useSyncExternalStore(subscribeNever, readHost, () => null)
  const [state, setState] = React.useState<UnlockState>({ status: "checking" })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    if (environment !== "ok") return
    const controller = new AbortController()
    void loadCredentialStatus(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (!result.ok) {
        setState({
          status: "check-failed",
          offline: result.reason === "offline",
        })
      } else if (result.status.sessionExpiresAt !== null && !expired) {
        router.replace(next)
      } else {
        // No live session: drop the cached user data. What was typed waits only where the session ran
        // out by itself: a lost phone's own key may be revoked while another one still stands.
        const { revoked, enrolled } = result.status
        clearUserCaches({
          keepWork: expired && result.status.cookieKeyStands === true,
        })
        setState({
          status: revoked
            ? "revoked"
            : !enrolled
              ? "not-enrolled"
              : expired
                ? "expired"
                : "ready",
        })
      }
    })
    return () => controller.abort()
  }, [environment, attempt, next, expired, router])

  const retry = React.useCallback(() => {
    setState({ status: "checking" })
    setAttempt((n) => n + 1)
  }, [])

  const run = React.useCallback(async () => {
    setState({ status: "waiting" })
    const result = await unlock()
    if (result.ok) {
      router.replace(next)
    } else if (result.reason === "rejected") {
      setState({ status: "rejected", message: result.message })
    } else {
      setState({ status: result.reason })
    }
  }, [next, router])

  const shown: UnlockState =
    environment === "wrong-origin" || environment === "unsupported"
      ? { status: environment }
      : state

  return (
    <UnlockCard
      state={shown}
      host={host}
      next={next}
      onUnlock={() => void run()}
      onRetry={retry}
    />
  )
}

export { UnlockCard, UnlockView }
export type { UnlockState }
