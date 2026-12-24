"use client"

import * as React from "react"
import { ArrowLeft } from "lucide-react"
import Link from "next/link"

import type { GateAccessView } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { AccessEditor } from "@/components/access/access-editor"
import { PasswordRemindersOff } from "@/components/password-notice"
import { AccessEditorSkeleton } from "@/components/skeletons"
import {
  declineSuggestion,
  loadAccess,
  saveAccess,
  tryAccess,
} from "@/lib/access/api"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import type { ViewLoad } from "@/lib/owner-settings"

function signedOut() {
  window.location.replace(expiredUnlockUrl(window.location.pathname))
}

/** Hands an answer on, unless the session ended: then the owner signs in again. */
function orSignIn<T extends { status: string }>(answer: T): T {
  if (answer.status === "expired") signedOut()
  return answer
}

type Load = ViewLoad<GateAccessView> | { status: "loading" }

/** The editor with the gate and core behind it. A page, a dialog or a card can all hold it. */
export function ConnectedAccessEditor() {
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    loadAccess(controller.signal).then(
      (next) => setLoad(orSignIn(next)),
      () => {
        // Aborted on unmount; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt])

  switch (load.status) {
    case "loading":
    case "expired":
      return (
        <>
          <p role="status" className="sr-only">
            Loading who gets what…
          </p>
          <AccessEditorSkeleton />
        </>
      )
    case "ready":
      return (
        <AccessEditor
          initial={load.view}
          onSave={async (value, strength) =>
            orSignIn(await saveAccess(value, strength))
          }
          onDecline={declineSuggestion}
          onTry={async (request, signal) =>
            orSignIn(await tryAccess(request, signal))
          }
        />
      )
    default:
      return (
        <div className="flex flex-col gap-3">
          <p role="alert" className="text-sm text-destructive">
            {load.status === "unreachable"
              ? "Eido on your Mac did not answer. Check that Tailscale is connected."
              : "The access rules could not be read."}
          </p>
          <Button
            variant="outline"
            className="min-h-11 self-start"
            onClick={() => {
              setLoad({ status: "loading" })
              setAttempt((n) => n + 1)
            }}
          >
            Retry
          </Button>
        </div>
      )
  }
}

export function AccessView() {
  return (
    <>
      <header className="flex flex-col gap-1">
        <Link
          href="/settings"
          className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Who gets what</h1>
      </header>
      <ConnectedAccessEditor />
      <PasswordRemindersOff />
    </>
  )
}
