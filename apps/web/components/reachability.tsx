"use client"

import * as React from "react"

import { useServerFacts } from "@/components/things/server-facts"
import {
  BACKEND_PROBE,
  backendsDown,
  isDown,
  onBackendHeard,
  setBackend,
  subscribeBackends,
  type Backend,
  type BackendsDown,
} from "@/lib/backends"
import { aboutInfo, BUILD_HEADER } from "@/lib/settings"
import { tracedFetch } from "@/lib/traced-fetch"

type Reachability = "reachable" | "unreachable"

const ReachabilityContext = React.createContext<Reachability>("reachable")

/** What the web server that answers now was built from; null until it said so. */
const ServerBuildContext = React.createContext<string | null>(null)

const PROBE_URL = "/healthz"
const RETRY_MS = 15_000
/** The web server answers this one from memory. */
const PROBE_LIMIT_MS = 8_000
const BACKENDS: readonly Backend[] = ["core", "gate"]

const isVisible = () => document.visibilityState === "visible"

/** Which of core and the gate do not answer while the web server does. */
function useBackendsDown(): BackendsDown {
  return React.useSyncExternalStore<BackendsDown>(
    subscribeBackends,
    backendsDown,
    () => "none"
  )
}

/**
 * Notices from the app's own requests that core or the gate is down, asks once more to be sure, and
 * then asks every 15 s, only while the page is visible, until it answers. Nothing is asked while
 * both answer. `probeWeb` says whether the web server answers: when it does not, the device is
 * offline or the Mac is away, which the other banner says.
 */
function useBackendWatch(probeWeb: () => Promise<boolean>) {
  const down = useBackendsDown()

  React.useEffect(() => {
    const checking = new Set<Backend>()
    // Every request reports here, the probe included, so a probe needs no reading of its own.
    const ask = (backend: Backend) =>
      tracedFetch(BACKEND_PROBE[backend], { cache: "no-store" }).then(
        () => undefined,
        () => undefined
      )
    return onBackendHeard((backend, heard) => {
      if (heard === "answered") {
        checking.delete(backend)
        setBackend(backend, true)
        return
      }
      // It may only be busy, and what was sent still runs: this asks about the Mac, nothing else.
      if (heard === "slow") return void probeWeb()
      if (isDown(backendsDown(), backend)) return
      if (checking.has(backend)) return
      checking.add(backend)
      void (async () => {
        const webAnswers = heard === "proxy-error" || (await probeWeb())
        if (webAnswers) {
          await ask(backend)
          // An answer has taken it off the list by now.
          if (checking.has(backend)) setBackend(backend, false)
        }
        checking.delete(backend)
      })()
    })
  }, [probeWeb])

  React.useEffect(() => {
    if (down === "none") return
    const ask = () => {
      if (!isVisible()) return
      for (const backend of BACKENDS)
        if (isDown(down, backend))
          tracedFetch(BACKEND_PROBE[backend], { cache: "no-store" }).catch(
            () => undefined
          )
    }
    const timer = window.setInterval(ask, RETRY_MS)
    document.addEventListener("visibilitychange", ask)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", ask)
    }
  }, [down])

  // What is known here ends with the page.
  React.useEffect(
    () => () => {
      for (const backend of BACKENDS) setBackend(backend, true)
    },
    []
  )
}

/**
 * Tracks whether this device can reach Eido: the browser reports offline, or the
 * same-origin health probe fails (for example Tailscale is disconnected). It also watches whether
 * core and the gate answer behind it (`useBackendsDown`).
 */
function ReachabilityProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = React.useState<Reachability>("reachable")
  const [build, setBuild] = React.useState<string | null>(null)

  const probe = React.useCallback(
    () =>
      tracedFetch(PROBE_URL, { cache: "no-store" }, PROBE_LIMIT_MS).then(
        (response) => {
          setState(response.ok ? "reachable" : "unreachable")
          const answers = response.headers.get(BUILD_HEADER)
          if (response.ok && answers !== null) setBuild(answers)
          return response.ok
        },
        () => {
          setState("unreachable")
          return false
        }
      ),
    []
  )
  useBackendWatch(probe)

  React.useEffect(() => {
    const check = () => void probe()
    const onVisible = () => {
      if (isVisible()) check()
    }
    check()
    window.addEventListener("online", check)
    window.addEventListener("offline", check)
    window.addEventListener("focus", check)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.removeEventListener("online", check)
      window.removeEventListener("offline", check)
      window.removeEventListener("focus", check)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [probe])

  React.useEffect(() => {
    if (state !== "unreachable") return
    const timer = window.setInterval(() => void probe(), RETRY_MS)
    return () => window.clearInterval(timer)
  }, [state, probe])

  return (
    <ReachabilityContext.Provider value={state}>
      <ServerBuildContext.Provider value={build}>
        {children}
      </ServerBuildContext.Provider>
    </ReachabilityContext.Provider>
  )
}

/** Pages use this to disable Approve and signing while Eido cannot be reached. */
function useReachability(): Reachability {
  return React.useContext(ReachabilityContext)
}

/** Which build answers now, when it is not the one this page came from (`lib/settings.ts`). */
function useNewerBuild(): string | null {
  const now = React.useContext(ServerBuildContext)
  const { runningCommit } = useServerFacts()
  const own = aboutInfo(undefined, runningCommit)?.buildId ?? null
  return own === null || now === own ? null : now
}

export { ReachabilityProvider, useBackendsDown, useNewerBuild, useReachability }
