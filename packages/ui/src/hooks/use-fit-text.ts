import * as React from "react"

/** Set to the height of its text. Its parent holds its own height meanwhile, so nothing scrolls. */
function fit(box: HTMLTextAreaElement): void {
  const holder = box.parentElement
  if (holder !== null)
    holder.style.minHeight = `${String(holder.offsetHeight)}px`
  box.style.height = "auto"
  const border = box.offsetHeight - box.clientHeight
  box.style.height = `${String(box.scrollHeight + border)}px`
  if (holder !== null) holder.style.minHeight = ""
}

/**
 * Keeps a text box as high as its text where the browser has no `field-sizing: content`, so that no
 * line is out of view. `value` is the text, for a box whose text does not come from typing alone.
 */
export function useFitText(
  ref: React.RefObject<HTMLTextAreaElement | null>,
  value: unknown
): void {
  React.useLayoutEffect(() => {
    if (ref.current !== null && !CSS.supports("field-sizing", "content"))
      fit(ref.current)
  }, [ref, value])
  React.useEffect(() => {
    const box = ref.current
    if (box === null || CSS.supports("field-sizing", "content")) return
    const refit = () => fit(box)
    box.addEventListener("input", refit)
    // Another width breaks the lines elsewhere.
    let width = box.offsetWidth
    const observer = new ResizeObserver(() => {
      if (box.offsetWidth === width) return
      width = box.offsetWidth
      refit()
    })
    observer.observe(box)
    return () => {
      box.removeEventListener("input", refit)
      observer.disconnect()
    }
  }, [ref])
}
