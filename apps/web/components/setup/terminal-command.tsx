"use client"

import { Check, Copy } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"

const COPIED_MS = 3_000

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
  const where = command.startsWith("pnpm ")
    ? "Terminal on the Mac, in eido's folder"
    : "Terminal on the Mac"
  return (
    <div className="flex flex-col gap-2">
      {label === undefined ? null : (
        <p className="text-sm font-medium">{label}</p>
      )}
      <div className="flex items-center gap-1 rounded-xl border bg-muted/50 py-1 pr-1 pl-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5">
          <span className="text-xs text-muted-foreground">{where}</span>
          <code className="font-mono text-sm break-words">{command}</code>
        </div>
        <Button
          type="button"
          variant="ghost"
          onClick={() => void onCopy()}
          className="size-11 self-start"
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

export { TerminalCommand }
