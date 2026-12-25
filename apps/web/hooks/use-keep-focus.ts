import * as React from "react"

/**
 * Keeps the keyboard's place in the card at `root`. A press often takes away the control that was
 * pressed, or switches it off, and a browser then leaves nothing focused. The focus goes to `next`
 * instead, or to the card itself, and back to a control that was only off for a while. An owner
 * who went somewhere else is left there.
 */
export function useKeepFocus(
  root: React.RefObject<HTMLElement | null>,
  next?: (root: HTMLElement) => HTMLElement | null
): void {
  const find = React.useEffectEvent((card: HTMLElement) => next?.(card) ?? card)
  React.useEffect(() => {
    const card = root.current
    if (card === null) return
    let last: HTMLElement | null = null
    /** The control that is off, and what holds the focus for it meanwhile. */
    let off: { control: HTMLElement; holder: HTMLElement } | null = null
    const onFocus = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement)) return
      last = target
      if (target !== off?.holder) off = null
    }
    const onBlur = ({ target, relatedTarget }: FocusEvent) => {
      if (relatedTarget instanceof Node && card.contains(relatedTarget)) return
      // Some browsers say this of a control that is being taken away too, before it is.
      queueMicrotask(() => {
        if (last === null || last !== target) return
        if (!last.isConnected || last.matches(":disabled")) return
        last = null
        off = null
      })
    }
    const keep = () => {
      const { activeElement } = document
      const nowhere = activeElement === null || activeElement === document.body
      if (off?.control.isConnected && !off.control.matches(":disabled")) {
        if (nowhere || activeElement === off.holder) off.control.focus()
        off = null
      } else if (last?.isConnected === false) {
        if (nowhere) find(card).focus()
      } else if (
        last?.matches(":disabled") &&
        (nowhere || activeElement === last)
      ) {
        off = { control: last, holder: find(card) }
        off.holder.focus({ preventScroll: true })
      }
    }
    const changes = new MutationObserver(keep)
    changes.observe(card, {
      attributeFilter: ["disabled"],
      childList: true,
      subtree: true,
    })
    card.addEventListener("focusin", onFocus)
    card.addEventListener("focusout", onBlur)
    return () => {
      changes.disconnect()
      card.removeEventListener("focusin", onFocus)
      card.removeEventListener("focusout", onBlur)
    }
  }, [root])
}
