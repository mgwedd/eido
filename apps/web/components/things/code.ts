"use client"

import * as React from "react"

import { THING_CODE } from "@/components/things"
import type { ThingProps } from "@/components/things/context"
import { canOpen, THINGS, type ThingKind } from "@/lib/things"

type Component = React.ComponentType<ThingProps>

const loaded = new Map<ThingKind, Component>()
const coming = new Map<ThingKind, Promise<Component>>()

/** The code of a thing, asked for once. One that did not come is asked for anew the next time. */
function loadCode(kind: ThingKind): Promise<Component> {
  const asked = coming.get(kind)
  if (asked !== undefined) return asked
  const code = THING_CODE[kind]().then(({ default: Thing }) => {
    loaded.set(kind, Thing)
    return Thing
  })
  coming.set(kind, code)
  code.catch(() => coming.delete(kind))
  return code
}

type CodeState =
  | { status: "loading" }
  | { status: "ready"; Thing: Component }
  | { status: "failed" }

/**
 * The component of a thing: at once when its code is here, else as soon as it comes. It is not a
 * `React.lazy`, whose place React holds for 300 ms once it has shown that something is loading.
 */
export function useThingCode(kind: ThingKind): {
  state: CodeState
  retry: () => void
} {
  const [state, setState] = React.useState<CodeState>(() => {
    const Thing = loaded.get(kind)
    return Thing === undefined
      ? { status: "loading" }
      : { status: "ready", Thing }
  })
  const [tries, setTries] = React.useState(1)
  const waits = state.status === "loading"
  React.useEffect(() => {
    if (!waits) return
    let here = true
    loadCode(kind).then(
      (Thing) => here && setState({ status: "ready", Thing }),
      () => here && setState({ status: "failed" })
    )
    return () => {
      here = false
    }
  }, [kind, waits])
  return {
    state,
    retry: () => {
      // After an update the page may ask for code that is gone. Only a reload gets past that, and
      // it brings the open cards back.
      if (tries > 1) return window.location.reload()
      setTries(tries + 1)
      setState({ status: "loading" })
    },
  }
}

/** How long a chat that is not idle is left alone before it is looked at again. */
export const LOOK_AGAIN_MS = 500

const BUSY = '[aria-busy="true"], [data-slot="skeleton"]'

declare global {
  interface Navigator {
    /** Not in every browser. */
    readonly connection?: { saveData?: boolean; effectiveType?: string }
  }
}

/** The owner saves data, or the connection is slow. */
function sparing(): boolean {
  const { connection } = navigator
  return (
    connection?.saveData === true ||
    (connection?.effectiveType ?? "4g") !== "4g"
  )
}

/** Runs `run` when the browser has nothing better to do. The answer calls it off. */
function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback !== "function") {
    const timer = setTimeout(run, 1)
    return () => clearTimeout(timer)
  }
  const id = window.requestIdleCallback(run)
  return () => window.cancelIdleCallback(id)
}

/**
 * Fetches the code of the cards one after another while the chat is idle, so that a card opens
 * with it at hand. Idle is that nothing on the page is still loading, being answered or signed: the
 * day or the answer the owner came for is there first. It ends for good on a slow connection,
 * where data is saved, and when code does not come; a card then fetches its own as it opens.
 */
export function useCodeAhead(devPanel: boolean): void {
  React.useEffect(() => {
    const kinds = THINGS.map(({ kind }) => kind).filter((kind) =>
      canOpen(kind, devPanel)
    )
    let callOff: () => void = () => undefined
    let here = true
    const look = () => {
      const next = kinds.find((kind) => !loaded.has(kind))
      if (next === undefined || sparing()) return
      if (document.querySelector(BUSY) !== null) {
        const timer = setTimeout(look, LOOK_AGAIN_MS)
        callOff = () => clearTimeout(timer)
        return
      }
      loadCode(next).then(
        () => {
          if (here) callOff = whenIdle(look)
        },
        () => undefined
      )
    }
    callOff = whenIdle(look)
    return () => {
      here = false
      callOff()
    }
  }, [devPanel])
}
