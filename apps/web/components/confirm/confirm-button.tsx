"use client"

import * as React from "react"

import type { AccessConfirm } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { AuthenticatorIcon } from "@/components/authenticator-icon"
import {
  authenticatorCopy,
  useAuthenticatorLabel,
  type AuthenticatorLabel,
} from "@/lib/authenticator"

/** What a confirm button says: it names the passkey exactly when pressing it asks for one. */
function confirmLabel(
  action: string,
  strength: AccessConfirm,
  authenticator: AuthenticatorLabel
): string {
  return strength === "passkey" ? `${action} with ${authenticator}` : action
}

/**
 * The one button that confirms something (ADR 0023): an approval, a signed change, a sign-in.
 * `strength` is decided by the shared rules, never here. A passkey shows its icon and its name
 * before it is asked for; a tap shows neither. While `onConfirm` runs a second press does nothing,
 * and neither does the rest of a double click or of a key that is held down, which began on what
 * stood here before.
 */
export function ConfirmButton({
  strength,
  action,
  label,
  busy = false,
  disabled = false,
  onConfirm,
  children,
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof Button>,
  "onClick" | "aria-busy" | "action"
> & {
  strength: AccessConfirm
  /** What it does, as a verb: "Approve", "Open". */
  action: string
  /** The whole label, where the action names the passkey itself: "Create passkey". */
  label?: string
  busy?: boolean
  /** Absent on a submit button, whose form runs it. */
  onConfirm?: () => unknown
}) {
  const authenticator = useAuthenticatorLabel()
  const running = React.useRef(false)
  const passkey = strength === "passkey"
  const press = (event: React.MouseEvent) => {
    // The browser counts the clicks that follow each other in one place.
    if (event.detail > 1) return event.preventDefault()
    if (running.current || onConfirm === undefined) return
    const result = onConfirm()
    if (!(result instanceof Promise)) return
    running.current = true
    void result.finally(() => {
      running.current = false
    })
  }
  return (
    <Button
      data-strength={strength}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      onClick={press}
      onKeyDown={(event) => {
        if (event.repeat && event.key === "Enter") event.preventDefault()
      }}
      {...props}
      // "Send what I approved with Face ID" is wider than a small phone: it wraps in the button.
      className={cn("h-auto max-w-full py-1.5 whitespace-normal", className)}
    >
      {passkey ? <AuthenticatorIcon /> : null}
      <span>
        {busy && passkey
          ? `Waiting for ${authenticatorCopy(authenticator).waitingFor}…`
          : (label ?? confirmLabel(action, strength, authenticator))}
      </span>
      {children}
    </Button>
  )
}
