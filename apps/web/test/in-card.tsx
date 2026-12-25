import * as React from "react"
import { useKeptFocus } from "@/hooks/use-kept-focus"

/** A view inside a card, which keeps the keyboard for whatever is in it (`thing-card.tsx`). */
export function InCard({ children }: { children: React.ReactNode }) {
  const card = React.useRef<HTMLElement>(null)
  const content = React.useRef<HTMLDivElement>(null)
  useKeptFocus(content, card)
  return (
    <section ref={card} tabIndex={-1} data-card="">
      <div ref={content}>{children}</div>
    </section>
  )
}
