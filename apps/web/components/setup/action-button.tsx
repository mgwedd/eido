"use client"

import { ExternalLink } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import type { SetupActionView } from "@eido/schemas"
import { buttonVariants } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { PRESS } from "@/components/setup/marks"
import { SettingForm } from "@/components/setup/setting-form"
import {
  CheckInTerminal,
  TerminalCommand,
} from "@/components/setup/terminal-command"
import { useLate } from "@/hooks/use-live"
import { askRepair } from "@/lib/setup/setup"
import { isThingKind, thingHref } from "@/lib/things"

type Of<K extends SetupActionView["kind"]> = Extract<
  SetupActionView,
  { kind: K }
>

const PRIVACY = "Privacy & Security"
/** Where each pane is, with the names macOS shows. */
const PANE: Record<Of<"mac">["pane"], readonly string[]> = {
  automation: [PRIVACY, "Automation"],
  calendars: [PRIVACY, "Calendars"],
  reminders: [PRIVACY, "Reminders"],
  "full-disk-access": [PRIVACY, "Full Disk Access"],
  "login-items": ["General", "Login Items & Extensions"],
  filevault: [PRIVACY, "FileVault"],
  storage: ["General", "Storage"],
}

function MacSetting({ action }: { action: Of<"mac"> }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium">{action.label}</p>
      <div className="flex flex-col gap-0.5 rounded-xl border bg-muted/50 px-3 py-2.5">
        <span className="text-xs text-muted-foreground">
          {["System Settings on the Mac", ...PANE[action.pane]].join(" › ")}
        </span>
        {/* Some panes are one switch, named like the pane itself. */}
        {PANE[action.pane].at(-1) === action.where ? null : (
          <span className="text-sm break-words">{action.where}</span>
        )}
      </div>
    </div>
  )
}

/** The slowest repair, starting the model, is done by then. */
const REPAIR_MS = 2 * 60_000

function RepairButton({
  action,
  primary,
  onDone,
}: {
  action: Of<"repair">
  primary: boolean
  onDone: () => void
}) {
  const [state, setState] = React.useState<"idle" | "busy" | "asked">("idle")
  const [refusal, setRefusal] = React.useState<string | null>(null)
  const [askedAt, setAskedAt] = React.useState<number | null>(null)
  // What was wrong is still on screen, so it did not help.
  const late = useLate(askedAt, REPAIR_MS)
  async function repair() {
    setState("busy")
    setRefusal(null)
    setAskedAt(null)
    const outcome = await askRepair(action.repair)
    if (outcome.status === "failed") {
      setRefusal(outcome.message)
      setState("idle")
      return
    }
    setState("asked")
    setAskedAt(Date.now())
    onDone()
  }
  const line = {
    idle: "",
    busy: "Asking the Mac…",
    asked: late ? "That did not put it right." : "On it.",
  }[state]
  return (
    <div className="flex flex-col gap-2">
      <ConfirmButton
        strength="passkey"
        action={action.label}
        variant={primary ? "default" : "outline"}
        busy={state === "busy"}
        focusableWhenDisabled
        onConfirm={repair}
        className={PRESS}
      />
      <p
        role="status"
        data-region="repair"
        className={line === "" ? "sr-only" : "text-sm text-muted-foreground"}
      >
        {line}
      </p>
      {late ? <CheckInTerminal /> : null}
      {refusal === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {refusal}
        </p>
      )}
    </div>
  )
}

/**
 * What a person presses, or does on the Mac, for one step or one fix. The label and everything in
 * it come from eido's own declarations. `onDone` runs once the Mac took it, to look again.
 */
function ActionButton({
  action,
  primary = true,
  onDone,
}: {
  action: SetupActionView
  primary?: boolean
  onDone: () => void
}) {
  const button = cn(
    buttonVariants({ variant: primary ? "default" : "outline" }),
    PRESS
  )
  switch (action.kind) {
    case "open":
      // The gate can be a version ahead for a moment and name a card this page has not got.
      return isThingKind(action.thing) ? (
        <Link
          href={thingHref(
            action.thing,
            Object.fromEntries(
              (action.params ?? []).map(({ name, value }) => [name, value])
            )
          )}
          className={button}
        >
          {action.label}
        </Link>
      ) : null
    case "link":
      // Only a real web address becomes a link, whatever sent it.
      return action.url.startsWith("https://") ? (
        <a
          href={action.url}
          target="_blank"
          rel="noreferrer"
          className={button}
        >
          {action.label}
          <ExternalLink aria-hidden />
          <span className="sr-only">, opens in a new tab</span>
        </a>
      ) : (
        <p className="text-sm break-words">
          {action.label}: {action.url}
        </p>
      )
    case "terminal":
      return <TerminalCommand label={action.label} command={action.command} />
    case "mac":
      return <MacSetting action={action} />
    case "setting":
      return <SettingForm action={action} primary={primary} onDone={onDone} />
    case "repair":
      return <RepairButton action={action} primary={primary} onDone={onDone} />
  }
}

export { ActionButton }
