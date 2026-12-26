"use client"

import { ChevronRight } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import { useNewerBuild } from "@/components/reachability"
import { Bullet } from "@/components/setup/marks"
import { useLate, useLive, type Live } from "@/hooks/use-live"
import { defaultsPutOff } from "@/hooks/use-access-review"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { fitsOver, notices } from "@/lib/setup/notices"
import { broken, forPerson, loadSetup } from "@/lib/setup/setup"
import { thingHref, type ThingKind } from "@/lib/things"
import { loadUpdate } from "@/lib/update/update"

const SOON_MS = 5_000
const LATER_MS = 60_000
/** A restart or an update is over by then; before that, silence is no news. */
const QUIET_MS = 2 * 60_000

const valueOf = <T,>(live: Live<T>): T | undefined =>
  live.status === "ready" ? live.value : undefined

/**
 * At most one calm line at the chat's start: what stops eido, what an update left to look at, a
 * newer version, or what is left to set up. It opens the card that has the rest. It waits for both
 * answers, so it never says one thing and then another, and it keeps quiet while the open card asks
 * the owner for something, so they are asked one thing at a time.
 */
export function NoticeLine({ active }: { active: ThingKind | undefined }) {
  /** Since when the part that keeps eido running does not answer. */
  const [quietSince, setQuietSince] = React.useState<number | null>(null)
  // Read again while it has something to say, so the line goes once that is done.
  const setup = useLive(
    loadSetup,
    (now) => {
      if (now.status !== "ready") return null
      if (now.value.mac === "not-answering") return SOON_MS
      return forPerson(now.value).length > 0 || broken(now.value).length > 0
        ? LATER_MS
        : null
    },
    ({ mac }) =>
      setQuietSince((since) =>
        mac === "answering" ? null : (since ?? Date.now())
      )
  )
  // The day's question was answered or put off, so this line may have its turn.
  useSettingsChanged(setup.refresh)
  const quiet = useLate(quietSince, QUIET_MS)
  const update = useLive(loadUpdate, (now) => {
    if (now.status !== "ready") return null
    const { run, last, offer } = now.value
    if (run !== undefined) return SOON_MS
    return offer !== undefined || last?.seen === false ? LATER_MS : null
  })
  const old = useNewerBuild() !== null
  if (setup.live.status === "loading" || update.live.status === "loading")
    return null
  const known = valueOf(setup.live)
  const notice = notices(
    known?.mac === "answering" || quiet ? known : undefined,
    valueOf(update.live)
  )
  if (notice === null || !fitsOver(notice, active, known, defaultsPutOff()))
    return null
  // The banner says that eido was updated and offers the new app, which then says what is new.
  if (old && notice.mark === "so") return null
  return (
    <div role="status" data-region="notice" className="px-4 md:px-5">
      <Link
        href={thingHref(notice.thing)}
        className="mx-auto flex min-h-11 max-w-[720px] items-center gap-2.5 rounded-lg text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Bullet mark={notice.mark} />
        <span className="min-w-0 flex-1">{notice.text}</span>
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground"
        />
      </Link>
    </div>
  )
}
