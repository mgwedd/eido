"use client"

import * as React from "react"

/** Long enough to see that something else stands there now, and to hold back a second press. */
export const SECOND_PRESS_MS = 1_000
/** The click of a touch comes this long after the finger left, at the most. */
const CLICK_MS = 350
/** How often a press that is held is looked at. */
const HELD_MS = 50

/** The press that is going on anywhere on the page, and when the last one ended. */
const press = { down: false, endedAt: -Infinity }

// Listened to from the start: a press may have begun before the card came that it would land on.
if (typeof window !== "undefined") {
  const options = { capture: true, passive: true }
  const ended = () => {
    press.down = false
    press.endedAt = performance.now()
  }
  window.addEventListener("pointerdown", () => (press.down = true), options)
  // A menu takes the end of the press that opened it.
  for (const end of ["pointerup", "pointercancel", "contextmenu"])
    window.addEventListener(end, ended, options)
  // A mouse let go outside the window says so only when it is back.
  window.addEventListener(
    "pointermove",
    ({ buttons }) => {
      if (press.down && buttons === 0) ended()
    },
    options
  )
}

/** Calls `done` once this was drawn, stood for `wait` and no press from before is left. */
function afterStanding(wait: number, done: () => void): () => void {
  let frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let drawnAt = 0
  const look = () => {
    const clicked = press.endedAt > drawnAt ? press.endedAt + CLICK_MS : 0
    const left = press.down
      ? HELD_MS
      : Math.max(drawnAt + wait, clicked) - performance.now()
    if (left > 0) {
      timer = setTimeout(look, left)
      return
    }
    document.removeEventListener("visibilitychange", start)
    done()
  }
  const stop = () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
  // A hidden page draws no frame, so the time in which nobody can look does not count.
  const start = () => {
    stop()
    frame = requestAnimationFrame(() => {
      drawnAt = performance.now()
      look()
    })
  }
  start()
  document.addEventListener("visibilitychange", start)
  return () => {
    stop()
    document.removeEventListener("visibilitychange", start)
  }
}

/**
 * Whether a press now is meant for what is shown. What came up by itself takes none until it has
 * stood on screen for a moment, so that the second half of a double press never decides it unread;
 * and nothing takes a press that began before it was there. `shown` names it, null while there is
 * nothing to see yet; anything after the first that is shown here came up by itself.
 */
export function useSecondPressOver(
  shown: string | object | null,
  cameUp: boolean
): boolean {
  const [stood, setStood] = React.useState<string | object | null>(null)
  const last = React.useRef<string | object | null>(null)
  const opened = React.useEffectEvent(() => !cameUp)
  React.useEffect(() => {
    if (shown === null) return
    const isFirst = last.current === null || last.current === shown
    last.current = shown
    return afterStanding(isFirst && opened() ? 0 : SECOND_PRESS_MS, () =>
      setStood(shown)
    )
  }, [shown])
  return shown !== null && stood === shown
}

/**
 * Whether this still is what the owner found when they opened it: true until another takes its
 * place, and never again after. Undefined while it is not known yet.
 */
export function useStillFirst(what: string | null | undefined): boolean {
  const [first, setFirst] = React.useState(what)
  const [still, setStill] = React.useState(true)
  if (first === undefined && what !== undefined) setFirst(what)
  if (still && first !== undefined && what !== undefined && what !== first)
    setStill(false)
  return still
}
