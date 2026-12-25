import Link from "next/link"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import type { NotRun } from "@/lib/exec-outcome"

/**
 * The Queue's word after an approval whose write did not run. The text is the live region (an
 * alert, the approval is signed but nothing was sent); the link to Activity, where the intent can
 * be retried when it was refused, sits beside it so the alert reads as one sentence.
 */
function ExecOutcomeBanner({
  outcome,
  text,
}: {
  outcome: NotRun
  text: string
}) {
  return (
    <div data-outcome={outcome} className="flex flex-col gap-2">
      <Alert
        role="alert"
        variant={outcome === "unknown" ? "default" : "destructive"}
      >
        <AlertDescription>{text}</AlertDescription>
      </Alert>
      <Link
        href="/activity"
        className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-2 md:pointer-fine:min-h-8"
      >
        See in Activity
      </Link>
    </div>
  )
}

export { ExecOutcomeBanner }
