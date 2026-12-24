"use client"

import type { AccessConfirm } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { ConfirmButton } from "@/components/confirm/confirm-button"

export type BarNotice = { role: "status" | "alert"; text: string }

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
        {notice === null ? null : (
          <p
            role={notice.role}
            className={
              notice.role === "alert"
                ? "text-destructive"
                : "text-muted-foreground"
            }
          >
            {notice.text}
          </p>
        )}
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
