"use client"

import * as React from "react"

const isOff = (element: Element) => element.matches(":disabled")

/** What Tab stops at inside an element, in order. */
const stopsIn = (root: HTMLElement): HTMLElement[] =>
  [
    ...root.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, [tabindex]"
    ),
  ].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !isOff(element) &&
      element.closest('[hidden], [inert], [aria-hidden="true"]') === null &&
      element.checkVisibility()
  )

/**
 * Keeps the keyboard in a card when the control that has it goes away, as Undo and Remove do once
 * pressed: it moves to what stands there now, else to the control before, else to the card. A
 * control that was only off for a moment gets it back. Where a part of the card moves the focus
 * itself, that stands.
 */
export function useKeptFocus(
  content: React.RefObject<HTMLElement | null>,
  card: React.RefObject<HTMLElement | null>
): void {
  React.useEffect(() => {
    const root = content.current
    if (root === null) return
    let held: HTMLElement | null = null
    let wasOff = false
    /** The stops before it, the nearest first. */
    let before: HTMLElement[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const nowhere = () =>
      document.activeElement === null ||
      document.activeElement === document.body

    const onFocus = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement)) return
      held = target
      wasOff = false
      const stops = stopsIn(root)
      before = stops.slice(0, Math.max(0, stops.indexOf(target))).reverse()
    }
    const onBlur = ({ relatedTarget }: FocusEvent) => {
      if (relatedTarget instanceof Element) {
        // A question asked over the card gives the focus back to it.
        if (relatedTarget.closest('[role="dialog"], [role="alertdialog"]'))
          return
        if (!root.contains(relatedTarget)) held = null
        return
      }
      // The owner pressed beside it. The browser says the same of a control that went away.
      setTimeout(() => {
        if (held?.isConnected === true && !isOff(held) && nowhere()) held = null
      })
    }
    const look = () => {
      if (held === null) return
      if (held.isConnected) {
        if (isOff(held)) wasOff = true
        else if (wasOff) {
          wasOff = false
          if (nowhere()) held.focus()
        }
        return
      }
      if (!nowhere()) return
      const stops = stopsIn(root)
      const last = before.find((element) => stops.includes(element))
      held = null
      const next =
        stops[last === undefined ? 0 : stops.indexOf(last) + 1] ?? last
      ;(next ?? card.current)?.focus()
    }

    const observer = new MutationObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(look)
    })
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["disabled"],
    })
    // A dialog that closes leaves the end of the page.
    observer.observe(document.body, { childList: true })
    root.addEventListener("focusin", onFocus)
    root.addEventListener("focusout", onBlur)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      root.removeEventListener("focusin", onFocus)
      root.removeEventListener("focusout", onBlur)
    }
  }, [content, card])
}
