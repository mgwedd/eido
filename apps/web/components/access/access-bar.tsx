"use client"

import Link from "next/link"

import type { AccessConfirm } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import type { AccessSave } from "@/lib/access/api"
import { expiredUnlockUrl } from "@/lib/auth/unlock"

export type BarNotice = {
  role: "status" | "alert"
  text: string
  /** The session ended: what is on screen stays until the owner signs in again. */
  signIn?: true
}

/** What to say once saving came to something other than new rules in force. */
export function noticeOf(
  outcome: Exclude<AccessSave, { status: "saved" }>
): BarNotice {
  switch (outcome.status) {
    case "stale":
      return {
        role: "alert",
        text: "The rules changed somewhere else. This is what your change does to them now.",
      }
    case "opens":
      return {
        role: "alert",
        text: "This opens something after all, so it needs your passkey. Nothing changed.",
      }
    case "cancelled":
      return { role: "status", text: "Cancelled. Nothing changed." }
    case "expired":
      return {
        role: "alert",
        text: "Your session ended. Nothing changed.",
        signIn: true,
      }
    case "failed":
      return { role: "alert", text: outcome.message }
  }
}

/** Where the owner signs in again and comes back to this page. */
export function SignInLink() {
  return (
    <Link
      href={expiredUnlockUrl(window.location.pathname + window.location.search)}
      className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
    >
      Sign in
    </Link>
  )
}

export function SaveNotice({ notice }: { notice: BarNotice | null }) {
  if (notice === null) return null
  return (
    <div className="flex flex-wrap items-center gap-x-3 text-sm">
      <p
        role={notice.role}
        className={
          notice.role === "alert" ? "text-destructive" : "text-muted-foreground"
        }
      >
        {notice.text}
      </p>
      {notice.signIn === true ? <SignInLink /> : null}
    </div>
  )
}

/**
 * What saving the draft does, and the one button that does it. It names the passkey exactly when
 * the change opens something.
 */
export function AccessBar({
  words,
  strength,
  action,
  busy,
  notice,
  onSave,
  onDiscard,
}: {
  /** Empty when there is nothing to save; then only a notice shows. */
  words: readonly string[]
  strength: AccessConfirm
  action: string
  busy: boolean
  notice: BarNotice | null
  onSave: () => Promise<void>
  /** Absent when the draft is what is in force already. */
  onDiscard?: () => void
}) {
  const pending = words.length > 0
  if (!pending && notice === null) return null
  return (
    <div
      role="group"
      aria-label="Changes"
      className={cn(
        "sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border-t-2 bg-card px-4 py-3 max-md:in-[main]:bottom-[calc(53px+env(safe-area-inset-bottom))] @2xl/access:px-6",
        pending && strength === "passkey"
          ? "border-confirm-foreground"
          : "border-primary"
      )}
    >
      <div className="min-w-0 flex-[1_1_16rem] text-sm">
        {pending ? <p>{words.join(" ")}</p> : null}
        <SaveNotice notice={notice} />
      </div>
      {pending ? (
        <div className="flex flex-wrap gap-2">
          {onDiscard === undefined ? null : (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={onDiscard}
            >
              Discard
            </Button>
          )}
          <ConfirmButton
            strength={strength}
            action={action}
            busy={busy}
            className="min-h-11"
            onConfirm={onSave}
          />
        </div>
      ) : null}
    </div>
  )
}
