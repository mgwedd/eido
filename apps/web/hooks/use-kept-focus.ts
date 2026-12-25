"use client"

import * as React from "react"

/** Marks what takes the keyboard next in a card where the nearest control would be the wrong one. */
export const NEXT_FOCUS = "data-next-focus"

const QUESTION = '[role="dialog"], [role="alertdialog"]'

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

/** What comes before an element, the nearest first. */
const before = (stops: readonly HTMLElement[], element: HTMLElement) =>
  stops
    .filter(
      (stop) =>
        (element.compareDocumentPosition(stop) &
          Node.DOCUMENT_POSITION_PRECEDING) !==
        0
    )
    .reverse()

const rowOf = (element: HTMLElement) => element.closest<HTMLElement>("li, tr")

/** Gives the keyboard to a row, which a screen reader then reads whole. */
function focusRow(row: HTMLElement): void {
  if (!row.hasAttribute("tabindex")) {
    row.tabIndex = -1
    row.addEventListener("blur", () => row.removeAttribute("tabindex"), {
      once: true,
    })
  }
  row.focus()
}

/**
 * Keeps the keyboard in a card when the control that has it goes away, as Undo and Remove do once
 * pressed: it goes to the row that control was in, else to the one that stands there now, else to
 * the one before, else to the card. To the row and not to a control in it: the press may be held, or
 * come twice, and would undo or remove the next one too. A control outside any row takes it itself. A
 * control that was only off for a moment gets it back. Where a part of the card moves the focus
 * itself, that stands.
 *
 * A card that was just opened has the keyboard on its frame. A question asked from there gives it
 * back to the first button beside the content, so it is put on the frame again.
 */
export function useKeptFocus(
  content: React.RefObject<HTMLElement | null>,
  card: React.RefObject<HTMLElement | null>
): void {
  React.useEffect(() => {
    const root = content.current
    if (root === null) return
    let held: HTMLElement | null = null
    /** The row it is in. */
    let row: HTMLElement | null = null
    let wasOff = false
    /** What has the keyboard for a control that is off. */
    let holder: HTMLElement | null = null
    /** The stops before it, the nearest first. */
    let earlier: HTMLElement[] = []
    /** The frame that a question took it from. */
    let lender: HTMLElement | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const nowhere = () =>
      document.activeElement === null ||
      document.activeElement === document.body

    const onFocus = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement) || target === holder) return
      held = target
      row = rowOf(target)
      wasOff = false
      holder = null
      earlier = before(stopsIn(root), target)
    }
    const onBlur = ({ relatedTarget }: FocusEvent) => {
      if (relatedTarget instanceof Element) {
        // A question asked over the card gives the focus back to it.
        if (relatedTarget.closest(QUESTION)) return
        if (!root.contains(relatedTarget)) held = null
        return
      }
      // The owner pressed beside it. The browser says the same of a control that went away.
      setTimeout(() => {
        if (held?.isConnected === true && !isOff(held) && nowhere()) held = null
      })
    }
    const onLent = ({ target, relatedTarget }: FocusEvent) => {
      if (
        target instanceof HTMLElement &&
        target !== root &&
        target.contains(root) &&
        relatedTarget instanceof Element &&
        !relatedTarget.contains(root) &&
        relatedTarget.closest(QUESTION) !== null
      )
        lender = target
    }
    const onBack = ({ target }: FocusEvent) => {
      if (lender === null || !(target instanceof Element)) return
      if (card.current?.contains(target) !== true) return
      const frame = lender
      lender = null
      if (!root.contains(target)) frame.focus({ preventScroll: true })
    }
    const look = () => {
      if (held === null) return
      const marked = root.querySelector<HTMLElement>(`[${NEXT_FOCUS}]`)
      if (held.isConnected) {
        if (isOff(held)) {
          wasOff = true
          // It may stay off, and a browser leaves nothing focused then.
          if (
            marked !== null &&
            (nowhere() || document.activeElement === held)
          ) {
            holder = marked
            marked.focus({ preventScroll: true })
          }
        } else if (wasOff) {
          wasOff = false
          if (nowhere() || document.activeElement === holder) held.focus()
          holder = null
        }
        return
      }
      if (!nowhere() && document.activeElement !== holder) return
      if (marked !== null) {
        held = null
        holder = null
        marked.focus()
        return
      }
      held = null
      if (row !== null && root.contains(row)) return focusRow(row)
      const stops = stopsIn(root)
      const last = earlier.find((element) => stops.includes(element))
      const next =
        stops[last === undefined ? 0 : stops.indexOf(last) + 1] ?? last
      if (next === undefined) return card.current?.focus()
      const beside = rowOf(next)
      if (beside !== null && root.contains(beside)) focusRow(beside)
      else next.focus()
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
    document.addEventListener("focusout", onLent)
    document.addEventListener("focusin", onBack)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      root.removeEventListener("focusin", onFocus)
      root.removeEventListener("focusout", onBlur)
      document.removeEventListener("focusout", onLent)
      document.removeEventListener("focusin", onBack)
    }
  }, [content, card])
}
