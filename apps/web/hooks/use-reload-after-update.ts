"use client"

import * as React from "react"
import { useNewerBuild } from "@/components/reachability"
import { unsavedTitles } from "@/lib/unsaved-work"
import { updateFollowed } from "@/lib/update/watch"

const RELOADED_FOR = "eido.reloaded-for"

/** True once for each build: a page that comes back as it was is not loaded again and again. */
function firstTimeFor(build: string): boolean {
  try {
    if (window.sessionStorage.getItem(RELOADED_FOR) === build) return false
    window.sessionStorage.setItem(RELOADED_FOR, build)
    return true
  } catch {
    return false
  }
}

/**
 * Loads the page again when eido was updated while the owner was away and nothing here would be
 * lost or cut off: they come back to the new one. Once they touched the page it stays as it is, and
 * the banner offers it (`components/connection-banner.tsx`). A card that follows the update brings
 * the page forward itself, with what is new (`hooks/use-update.ts`), so this leaves it to that.
 */
export function useReloadAfterUpdate(busy: boolean): void {
  const build = useNewerBuild()
  const untouched = React.useRef(false)
  React.useEffect(() => {
    const away = () => {
      if (document.visibilityState === "hidden")
        untouched.current = !updateFollowed()
    }
    const touched = () => {
      untouched.current = false
    }
    document.addEventListener("visibilitychange", away)
    const options = { capture: true, passive: true }
    window.addEventListener("pointerdown", touched, options)
    window.addEventListener("keydown", touched, options)
    return () => {
      document.removeEventListener("visibilitychange", away)
      window.removeEventListener("pointerdown", touched, options)
      window.removeEventListener("keydown", touched, options)
    }
  }, [])
  React.useEffect(() => {
    if (build === null || busy || !untouched.current) return
    if (unsavedTitles().length > 0 || !firstTimeFor(build)) return
    window.location.reload()
  }, [build, busy])
}
