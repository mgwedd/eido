"use client"

import { usePathname } from "next/navigation"

import { Button, buttonVariants } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import { TerminalCommand } from "@/components/setup/terminal-command"
import { useLate, type LiveFailure } from "@/hooks/use-live"
import { expiredUnlockUrl } from "@/lib/auth/unlock"

/** A card before its first answer. */
function CardLoading({ label }: { label: string }) {
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="sr-only">
        {label}
      </p>
      <Skeleton className="h-5 w-2/5" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-11 w-32" />
    </div>
  )
}

const SAYS: Record<LiveFailure, string> = {
  expired: "You are signed out.",
  away: "eido is not answering on the Mac.",
  "mac-away": "The part that keeps eido running is not answering on the Mac.",
  error: "eido sent an answer this page cannot read.",
}

/** The Terminal way on, for when the part that would help is the part that is down. */
function CheckInTerminal() {
  return (
    <TerminalCommand
      label="Find out why, on the Mac:"
      command="pnpm stack:doctor"
    />
  )
}

/** A card that has nothing to show, and the one way on. */
function CardFailed({
  why,
  onRetry,
}: {
  why: LiveFailure
  onRetry: () => void
}) {
  const pathname = usePathname()
  return (
    <div className="flex flex-col gap-3">
      <p role="alert" className="text-sm">
        {SAYS[why]}
      </p>
      {why === "expired" ? (
        <a
          href={expiredUnlockUrl(pathname)}
          className={cn(buttonVariants(), "h-11 self-start px-4")}
        >
          Sign in
        </a>
      ) : (
        <>
          <CheckInTerminal />
          <Button
            variant="outline"
            onClick={onRetry}
            className="h-11 self-start px-4"
          >
            Try again
          </Button>
        </>
      )}
    </div>
  )
}

const QUIET_MS = 45_000

/** Said only once a restart would long be over; until then the card stays as it was. */
function NotHeard({ since }: { since: number | null }) {
  const late = useLate(since, QUIET_MS)
  return late ? (
    <div className="flex flex-col gap-2 border-t pt-3">
      <p role="alert" className="text-sm">
        eido has not answered for a while. This shows the last it said.
      </p>
      <CheckInTerminal />
    </div>
  ) : null
}

export { CardFailed, CardLoading, CheckInTerminal, NotHeard }
