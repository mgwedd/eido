"use client"

import * as React from "react"
import { Check, Copy, Download, KeyRound, TriangleAlert } from "lucide-react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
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
function RecoveryKeyCard({
  recoveryKey,
  overline,
  onContinue,
}: {
  recoveryKey: string
  overline: string
  onContinue: () => void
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
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 p-4">
      <p className="text-sm font-semibold tracking-wide">Eido</p>
      <Card className="w-full max-w-sm">
        <CardContent className="flex flex-col gap-5">
          <header className="flex flex-col gap-1.5">
            <p className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              {overline}
            </p>
            <h1 className="text-xl font-semibold tracking-tight">
              Save your recovery key
            </h1>
          </header>

          <div
            role="group"
            aria-label="Recovery key"
            className="flex flex-col gap-2 rounded-xl border bg-background p-4"
          >
            <span className="text-xs text-muted-foreground">Recovery key</span>
            <span className="font-mono text-xl leading-normal tracking-wide break-all">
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
            <Button type="submit" size="lg" className="h-12 rounded-xl">
              <KeyRound aria-hidden />
              Save in password manager
            </Button>
          </form>

          <div className="flex flex-col gap-2">
            <Button
              type="button"
              size="lg"
              variant="outline"
              onClick={() => void copyKey()}
              className="h-12 rounded-xl"
            >
              {save === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
              Copy key
            </Button>
            <Button
              type="button"
              size="lg"
              variant="outline"
              onClick={() => saveAsFile(recoveryKey)}
              className="h-12 rounded-xl"
            >
              <Download aria-hidden />
              Save as file
            </Button>
            <p role="status" className="min-h-4 text-xs text-muted-foreground">
              {SAVE_MESSAGE[save]}
            </p>
          </div>

          <Alert role="note">
            <TriangleAlert aria-hidden />
            <AlertDescription>
              Shown once. Eido keeps no copy it can show again. A password
              manager is the best place for it, and for all your passwords. If
              your passkey is in the same one, keep a printed copy too: losing
              the manager would lose both.
            </AlertDescription>
          </Alert>

          <label className="flex min-h-11 items-center gap-2.5 text-sm">
            <Checkbox
              checked={saved}
              onCheckedChange={(checked) => setSaved(checked)}
            />
            I saved this key somewhere safe
          </label>

          <Button
            type="button"
            size="lg"
            disabled={!saved}
            onClick={onContinue}
            className="h-12 rounded-xl"
          >
            Continue
          </Button>
        </CardContent>
      </Card>
    </div>
  )
}

export { RecoveryKeyCard }
