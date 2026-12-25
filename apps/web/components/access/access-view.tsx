import { ArrowLeft } from "lucide-react"
import Link from "next/link"

import AccessCard from "@/components/access/access-card"

/** The page around the card: where it is, and the way back. */
export function AccessView({
  params,
}: {
  params: Readonly<Record<string, string>>
}) {
  return (
    <>
      <header className="flex flex-col gap-1">
        <Link
          href="/settings"
          className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Who gets what</h1>
      </header>
      {/* On a phone the tab bar covers the foot of the page. */}
      <div className="rounded-xl border max-md:[--below-bar:calc(53px+env(safe-area-inset-bottom))]">
        <AccessCard params={params} size="full" />
      </div>
    </>
  )
}
