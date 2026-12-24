"use client"

import * as React from "react"
import { Check, Copy, Download, KeyRound } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { Checkbox } from "@eido/ui/components/checkbox"
import { RecoveryKeyField } from "@/components/recovery-key-field"
import {
  RECOVERY_KEY_FILE,
  keyLines,
  recoveryKeyFileText,
} from "@/lib/recovery"

const COPIED_MS = 2_000

type SaveState = "idle" | "offered" | "copied" | "failed"

const SAVE_MESSAGE: Record<SaveState, string> = {
  idle: "",
  offered:
    "Accept the offer to save. If your password manager made none, copy the key and add it there yourself.",
  copied: "Copied",
  failed: "This browser did not allow copying. Save the key as a file instead.",
}

/** Downloads the key as a text file, then frees the object URL. */
function saveAsFile(recoveryKey: string) {
  const url = URL.createObjectURL(
    new Blob([recoveryKeyFileText(recoveryKey)], { type: "text/plain" })
  )
  const link = document.createElement("a")
  link.href = url
  link.download = RECOVERY_KEY_FILE
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * The recovery key, shown once: after the first enrollment, after a recovery completes and
 * after a cancelled recovery. The key lives in this component's props and nowhere else; the
 * parent drops it on Continue. Continue stays disabled until the owner says they saved it.
 */
function RecoveryKeyPanel({
  recoveryKey,
  onContinue,
  done = "Continue",
}: {
  recoveryKey: string
  onContinue: () => void
  /** What the last button says: in a card there is nothing to go on to. */
  done?: "Continue" | "Done"
}) {
  const [saved, setSaved] = React.useState(false)
  const [save, setSave] = React.useState<SaveState>("idle")
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  )

  React.useEffect(() => () => clearTimeout(timer.current), [])

  const copyKey = React.useCallback(async () => {
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(recoveryKey)
      setSave("copied")
      timer.current = setTimeout(() => setSave("idle"), COPIED_MS)
    } catch {
      setSave("failed")
    }
  }, [recoveryKey])

  return (
    <>
      <p role="note" className="text-sm">
        You see this key once. If your passkey is in the same password manager,
        keep a printed copy too.
      </p>
      <div
        role="group"
        aria-label="Recovery key"
        className="rounded-xl bg-muted px-4 py-3"
      >
        <span className="font-mono text-lg leading-normal tracking-wide break-all">
          {keyLines(recoveryKey).map((line, index) => (
            <React.Fragment key={line}>
              {index > 0 ? <br /> : null}
              {line}
            </React.Fragment>
          ))}
        </span>
      </div>

      {/* Sending a form with a new password in it is what makes a manager offer to save it. */}
      <form
        aria-label="Save in your password manager"
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          clearTimeout(timer.current)
          setSave("offered")
        }}
      >
        {/* Not read-only, which some managers skip; what is typed over the key is dropped. */}
        <RecoveryKeyField
          purpose="save"
          value={recoveryKey}
          onChange={() => undefined}
        />
        <Button type="submit" className="min-h-11">
          <KeyRound aria-hidden />
          Save in password manager
        </Button>
      </form>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => void copyKey()}
            className="min-h-11 flex-1"
          >
            {save === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
            Copy key
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => saveAsFile(recoveryKey)}
            className="min-h-11 flex-1"
          >
            <Download aria-hidden />
            Save as file
          </Button>
        </div>
        <p role="status" className="min-h-5 text-sm text-muted-foreground">
          {SAVE_MESSAGE[save]}
        </p>
      </div>

      <label className="flex min-h-11 items-center gap-2.5 border-t pt-3 text-sm">
        <Checkbox
          checked={saved}
          onCheckedChange={(checked) => setSaved(checked)}
        />
        I saved this key somewhere safe
      </label>

      <Button
        type="button"
        disabled={!saved}
        onClick={onContinue}
        className="min-h-11"
      >
        {done}
      </Button>
    </>
  )
}

/** The key on a page of its own: after the first enrollment and after a recovery completes. */
function RecoveryKeyCard(panel: React.ComponentProps<typeof RecoveryKeyPanel>) {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 p-4">
      <p className="text-sm font-semibold tracking-wide">Eido</p>
      <Card className="w-full max-w-sm">
        <CardContent className="flex flex-col gap-5">
          <h1 className="text-xl font-semibold tracking-tight">
            Save your recovery key
          </h1>
          <RecoveryKeyPanel {...panel} />
        </CardContent>
      </Card>
    </div>
  )
}

export { RecoveryKeyCard, RecoveryKeyPanel }
