"use client"

import { ChevronRight } from "lucide-react"
import Link from "next/link"

import { Dot } from "@/components/things/marks"
import { useLive, type Live } from "@/hooks/use-live"
import { notices } from "@/lib/setup/notices"
import { forPerson, loadSetup, sortProblems } from "@/lib/setup/setup"
import { thingHref, type ThingKind } from "@/lib/things"
import { loadUpdate } from "@/lib/update/update"

const SOON_MS = 5_000
const LATER_MS = 60_000

const valueOf = <T,>(live: Live<T>): T | undefined =>
  live.status === "ready" ? live.value : undefined

/**
 * At most one calm line at the chat's start: what stops eido, what an update left to look at, a
 * newer version, or what is left to set up. It opens the card that has the rest.
 */
export function NoticeLine({ active }: { active: ThingKind | undefined }) {
  // Read again while it has something to say, so the line goes once that is done.
  const setup = useLive(loadSetup, (now) =>
    now.status === "ready" &&
    (forPerson(now.value).length > 0 ||
      sortProblems(now.value).wrong.length > 0)
      ? LATER_MS
      : null
  )
  const update = useLive(loadUpdate, (now) => {
    if (now.status !== "ready") return null
    const { run, last, offer } = now.value
    if (run !== undefined) return SOON_MS
    return offer !== undefined || last?.seen === false ? LATER_MS : null
  })
  const notice = notices(valueOf(setup.live), valueOf(update.live))
  // The card the owner is looking at says it already.
  if (notice === null || notice.thing === active) return null
  return (
    <div role="status" data-region="notice" className="px-4 md:px-5">
      <Link
        href={thingHref(notice.thing)}
        className="mx-auto flex min-h-11 max-w-[720px] items-center gap-2.5 rounded-lg text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Dot mark={notice.mark} />
        <span className="min-w-0 flex-1">{notice.text}</span>
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground"
        />
      </Link>
    </div>
  )
}
