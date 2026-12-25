// How the cleaner moves: details fly between the text and the row of hidden ones, and the words
// around them close up. It only animates what is already in its new place, so a browser that can't
// animate, or an owner who asked for less motion, sees the same screen without it.

export type Places = {
  /** Words by their place in the text. */
  words: Map<string, DOMRect>
  /** Details by number, where they stood in the text or in the row. */
  details: Map<string, DOMRect>
}

/** Enough for a screenful; the rest is out of sight and just takes its place. */
const MAX_WORDS = 600
const MAX_FLIGHTS = 14
const GLIDE_MS = 260
const FLIGHT_MS = 430

const inSight = (rect: DOMRect) =>
  rect.width > 0 && rect.bottom > -200 && rect.top < window.innerHeight + 200

function rectsOf(root: Element, attribute: string, most: number) {
  const rects = new Map<string, DOMRect>()
  for (const element of root.querySelectorAll(`[${attribute}]`)) {
    if (rects.size >= most) break
    const key = element.getAttribute(attribute)
    const [rect] = element.getClientRects()
    if (key !== null && rect !== undefined && !rects.has(key) && inSight(rect))
      rects.set(key, rect)
  }
  return rects
}

export const placesIn = (root: Element): Places => ({
  words: rectsOf(root, "data-at", MAX_WORDS),
  details: rectsOf(root, "data-detail", MAX_WORDS),
})

function glide(root: Element, before: Places["words"]) {
  let moved = 0
  for (const element of root.querySelectorAll("[data-at]")) {
    if (moved >= MAX_WORDS) return
    const from = before.get(element.getAttribute("data-at") ?? "")
    const [to] = element.getClientRects()
    if (from === undefined || to === undefined) continue
    const x = from.left - to.left
    const y = from.top - to.top
    if (Math.abs(x) < 1 && Math.abs(y) < 1) continue
    moved += 1
    // A word that changes lines fades in: a slide across the text would be hard to follow.
    element.animate(
      Math.abs(x) > 1 && Math.abs(y) > 1
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { transform: `translate(${String(x)}px,${String(y)}px)` },
            { transform: "none" },
          ],
      { duration: GLIDE_MS, easing: "cubic-bezier(.2,.8,.2,1)" }
    )
  }
}

function fly(value: string, from: DOMRect, to: DOMRect) {
  const ghost = document.createElement("span")
  ghost.textContent = value
  ghost.setAttribute("aria-hidden", "true")
  ghost.className =
    "pointer-events-none fixed top-0 left-0 z-50 max-w-72 truncate rounded-2xl bg-primary px-2 py-0.5 text-sm text-primary-foreground"
  document.body.append(ghost)
  const middle = {
    x: (from.left + to.left) / 2,
    y: Math.min(from.top, to.top) - 18,
  }
  const at = (x: number, y: number, scale: number) =>
    `translate(${String(x)}px,${String(y)}px) scale(${String(scale)})`
  const flight = ghost.animate(
    [
      { transform: at(from.left, from.top, 1.06) },
      { transform: at(middle.x, middle.y, 1.08), offset: 0.45 },
      { transform: at(to.left, to.top, 1), opacity: 0.9 },
    ],
    { duration: FLIGHT_MS, easing: "cubic-bezier(.3,.7,.2,1)" }
  )
  const done = () => {
    ghost.remove()
  }
  flight.finished.then(done, done)
}

/** Moves everything from where it stood to where it is. `values` are the details that changed side. */
export function playFrom(
  root: Element,
  before: Places,
  values: ReadonlyMap<number, string>
): void {
  if (typeof root.animate !== "function") return
  glide(root, before.words)
  const after = rectsOf(root, "data-detail", MAX_WORDS)
  let flights = 0
  for (const [n, value] of values) {
    const from = before.details.get(String(n))
    const to = after.get(String(n))
    if (from === undefined || to === undefined || flights >= MAX_FLIGHTS)
      continue
    flights += 1
    fly(value, from, to)
  }
}
