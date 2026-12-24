"use client"

import * as React from "react"

import { serviceWorkers } from "@/lib/service-worker"

/** Registers /sw.js with scope "/". Production only: in dev it would cache unhashed assets. */
function ServiceWorkerRegister() {
  React.useEffect(() => {
    if (process.env.NODE_ENV !== "production") return
    // A refused registration costs alerts and the offline page; the chat works without them.
    serviceWorkers()
      ?.register("/sw.js", { scope: "/" })
      .catch(() => undefined)
  }, [])

  return null
}

export { ServiceWorkerRegister }
