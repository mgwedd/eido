/** What on this page is not saved, by the title of the card it is in. */
const held = new Map<object, readonly string[]>()
let settled = false

const ask = (event: BeforeUnloadEvent) => {
  if (!settled) event.preventDefault()
}

/** While it is held, the browser asks before the page goes. Returns what lets go of it. */
export function holdUnsaved(titles: readonly string[]): () => void {
  const work = {}
  held.set(work, titles)
  window.addEventListener("beforeunload", ask)
  return () => {
    held.delete(work)
    if (held.size === 0) window.removeEventListener("beforeunload", ask)
  }
}

export const unsavedTitles = (): string[] => [
  ...new Set([...held.values()].flat()),
]

/** The owner has let go of all of it, so the page now goes without a question. */
export function leaveUnsaved(): void {
  settled = true
}
