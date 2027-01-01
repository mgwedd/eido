"use client"

import { Check, Copy } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { InfoTip } from "@/components/info-tip"

const COPIED_MS = 3_000

const ANYWHERE =
  "Terminal is an app on every Mac. A copy made on an iPhone with your Apple account can be pasted on a Mac close by."
const IN_FOLDER =
  "Type cd and a space, drag eido's folder into Terminal, press Return, then paste this. A copy made on an iPhone with your Apple account can be pasted on a Mac close by."

/** One command for Terminal on the Mac, copied with one press. */
function TerminalCommand({
  command,
  label,
}: {
  command: string
  /** What the command does, when nothing around it says so. */
  label?: string
}) {
  const [copy, setCopy] = React.useState<"idle" | "copied" | "failed">("idle")
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined)
  React.useEffect(() => () => clearTimeout(timer.current), [])

  async function onCopy() {
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(command)
      setCopy("copied")
      timer.current = setTimeout(() => setCopy("idle"), COPIED_MS)
    } catch {
      setCopy("failed")
    }
  }

  // eido's own commands only work from the folder it was cloned into.
  const inFolder = /(^|[\s;&])pnpm /.test(command)
  const where = inFolder
    ? "Terminal on the Mac, in eido's folder"
    : "Terminal on the Mac"
  return (
    <div className="flex flex-col gap-2">
      {label === undefined ? null : (
        <p className="text-sm font-medium">{label}</p>
      )}
      {/* With large text the button goes under the command, which then has the whole width. */}
      <div className="flex flex-wrap items-center gap-x-1 rounded-xl border bg-muted/50 py-1 pr-1 pl-3">
        <div className="flex min-w-0 flex-1 basis-40 flex-col gap-0.5 py-1.5">
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            {where}
            <InfoTip label="About Terminal on the Mac">
              {inFolder ? IN_FOLDER : ANYWHERE}
            </InfoTip>
          </span>
          <code className="font-mono text-sm break-words">{command}</code>
        </div>
        <Button
          type="button"
          variant="ghost"
          onClick={() => void onCopy()}
          className="ml-auto size-11 self-start"
          aria-label="Copy the command"
        >
          {copy === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
        </Button>
      </div>
      <span
        role="status"
        data-region="copy"
        className={
          copy === "failed" ? "text-xs text-muted-foreground" : "sr-only"
        }
      >
        {copy === "copied"
          ? "Copied."
          : copy === "failed"
            ? "This browser did not copy it. Select the command instead."
            : ""}
      </span>
    </div>
  )
}

/** The way on when the part that would help is the part that is down, or when a repair did not help. */
function CheckInTerminal() {
  return (
    <TerminalCommand
      label="Find out why, on the Mac:"
      command="pnpm stack:doctor"
    />
  )
}

export { CheckInTerminal, TerminalCommand }
