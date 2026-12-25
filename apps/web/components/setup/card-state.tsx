"use client"

import { Button, buttonVariants } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import { PRESS } from "@/components/setup/marks"
import { CheckInTerminal } from "@/components/setup/terminal-command"
import { ProblemLine } from "@/components/trace-lines"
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

/** A card that has nothing to show, and the one way on. */
function CardFailed({
  why,
  onRetry,
}: {
  why: LiveFailure
  onRetry: () => void
}) {
  return (
    <div className="flex flex-col gap-3">
      <ProblemLine>{SAYS[why]}</ProblemLine>
      {why === "expired" ? (
        <a
          href={expiredUnlockUrl(
            window.location.pathname + window.location.search
          )}
          className={cn(buttonVariants(), PRESS)}
        >
          Sign in
        </a>
      ) : (
        <>
          <CheckInTerminal />
          <Button variant="outline" onClick={onRetry} className={PRESS}>
            Retry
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
      <ProblemLine>
        eido has not answered for a while. This shows the last it said.
      </ProblemLine>
      <CheckInTerminal />
    </div>
  ) : null
}

export { CardFailed, CardLoading, NotHeard }
