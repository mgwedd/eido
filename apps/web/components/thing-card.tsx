"use client"

import * as React from "react"
import { createPortal } from "react-dom"
import { ChevronRight, Maximize2, X } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import { ReadProblem } from "@/components/day-section"
import { useThingCode } from "@/components/things/code"
import {
  ThingActiveProvider,
  ThingContentProvider,
  ThingTitleProvider,
  UnsavedWorkProvider,
  type TellUnsaved,
  type ThingSize,
} from "@/components/things/context"
import { useKeptFocus } from "@/hooks/use-kept-focus"
import type { CardEntry } from "@/lib/chat-log"
import { FULL_SIZE_ATTRIBUTE } from "@/lib/shortcuts"
import { thingOf } from "@/lib/things"

/** While the thing's own code is on its way; the thing shows its own loading after that. */
function CardSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-3 py-1">
      <Skeleton className="h-4 w-3/5 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-4/5 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-2/5 motion-reduce:animate-none" />
    </div>
  )
}

type BoundaryProps = { children: React.ReactNode }

/** Keeps one broken card from taking the chat down with it. */
class CardBoundary extends React.Component<
  BoundaryProps,
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  override render() {
    if (this.state.error === null) return this.props.children
    return (
      <ReadProblem
        text="This card stopped working."
        onRetry={() => this.setState({ error: null })}
      />
    )
  }
}

/** What stands in a card: its code is fetched the first time it shows, and it breaks alone. */
export function CardBody({ children }: { children: React.ReactNode }) {
  return (
    <CardBoundary>
      <React.Suspense fallback={<CardSkeleton />}>{children}</React.Suspense>
    </CardBoundary>
  )
}

/** The box of a card in the conversation. */
export const CARD_BOX = "rounded-2xl border bg-card p-4 text-card-foreground"

/** The thing itself, once its code is here. */
function CardContent({ card, size }: { card: CardEntry; size: ThingSize }) {
  const { state, retry } = useThingCode(card.kind)
  if (state.status === "loading") return <CardSkeleton />
  if (state.status === "failed")
    return <ReadProblem text="Couldn't load this card." onRetry={retry} />
  return <state.Thing params={card.params} size={size} />
}

/** An earlier card of a thing that is open further down: one line that opens it again. */
export function FoldedCard({
  card,
  onOpen,
}: {
  card: CardEntry
  onOpen: () => void
}) {
  return (
    <Button
      variant="ghost"
      className="min-h-11 px-2 font-normal text-muted-foreground"
      onClick={onOpen}
    >
      <ChevronRight aria-hidden />
      {thingOf(card.kind).title}, earlier
    </Button>
  )
}

function useCardNode(): HTMLDivElement {
  const [node] = React.useState(() => {
    const created = document.createElement("div")
    created.className = "min-w-0"
    return created
  })
  return node
}

/**
 * One thing in the conversation, or over it at full size. Both are the same component in the same
 * DOM node, moved between the two places, so what was typed or picked in the card is still there.
 */
export function ThingCard({
  card,
  full,
  active,
  asked,
  mayFocus,
  onFull,
  onClose,
  onTouch,
  onUnsaved,
}: {
  card: CardEntry
  full: boolean
  active: boolean
  /** Set when the owner opened it, a new object each time: it takes the keyboard. */
  asked: object | null
  /** Off while the owner is typing. */
  mayFocus: () => boolean
  onFull: () => void
  onClose: () => void
  /** The owner clicked or focused something in it. */
  onTouch: () => void
  /** Something in it is not saved, or all of it is again. */
  onUnsaved: (unsaved: boolean) => void
}) {
  const thing = thingOf(card.kind)
  const titleId = React.useId()
  const [title, setTitle] = React.useState<string | null>(null)
  const node = useCardNode()
  const inline = React.useRef<HTMLDivElement>(null)
  const layer = React.useRef<HTMLDivElement>(null)
  const section = React.useRef<HTMLElement>(null)
  const content = React.useRef<HTMLDivElement>(null)
  useKeptFocus(content, section)
  const sizeButton = React.useRef<HTMLButtonElement>(null)
  const wasFull = React.useRef(false)
  const unsaved = React.useRef(new Set<object>())
  const report = React.useRef(onUnsaved)
  React.useEffect(() => {
    report.current = onUnsaved
  })
  const tellUnsaved = React.useCallback<TellUnsaved>((work, on) => {
    if (on) unsaved.current.add(work)
    else unsaved.current.delete(work)
    report.current(unsaved.current.size > 0)
  }, [])

  const placed = React.useEffectEvent(() => {
    if (full) layer.current?.focus()
    else if (wasFull.current) sizeButton.current?.focus()
    wasFull.current = full
  })
  React.useLayoutEffect(() => {
    const place = inline.current
    if (place === null) return
    // The space the card leaves while it is full size, so the conversation behind does not jump.
    place.style.minHeight = full ? `${String(node.offsetHeight)}px` : ""
    ;(full ? layer.current : place)?.append(node)
    placed()
  }, [full, node])
  const takeFocus = React.useEffectEvent(() => {
    if (!full && mayFocus()) section.current?.focus({ preventScroll: true })
  })
  React.useLayoutEffect(() => {
    if (asked !== null) takeFocus()
  }, [asked])

  return (
    <>
      <div ref={inline} />
      {full &&
        createPortal(
          <div
            ref={layer}
            {...{ [FULL_SIZE_ATTRIBUTE]: "" }}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            tabIndex={-1}
            className="fixed inset-0 z-40 overflow-y-auto overscroll-contain bg-background outline-none"
          />,
          document.body
        )}
      {createPortal(
        <section
          ref={section}
          aria-labelledby={titleId}
          // What a card loads or counts down is its own to announce, not the conversation's.
          aria-live="off"
          tabIndex={-1}
          data-thing={card.kind}
          className={cn(
            "@container flex min-w-0 flex-col gap-3 outline-none",
            full
              ? "mx-auto w-full max-w-[1040px] px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]"
              : `${CARD_BOX} focus-visible:border-ring motion-safe:animate-in motion-safe:duration-150 motion-safe:fade-in-0`
          )}
          onFocusCapture={onTouch}
          onPointerDownCapture={onTouch}
        >
          <header
            className={cn(
              "flex min-h-8 items-center justify-between gap-3",
              full && "sticky top-0 z-10 bg-background py-2"
            )}
          >
            <h2
              id={titleId}
              className={cn(
                "min-w-0 font-heading font-semibold tracking-tight break-words",
                full ? "text-xl" : "text-lg"
              )}
            >
              {title ?? thing.title}
            </h2>
            {(full || thing.full === true) && (
              <Button
                ref={sizeButton}
                variant="ghost"
                size="icon"
                className="-my-1.5 -mr-2 size-11 text-muted-foreground"
                aria-label={full ? "Close full size" : "Open full size"}
                onClick={full ? onClose : onFull}
              >
                {full ? <X aria-hidden /> : <Maximize2 aria-hidden />}
              </Button>
            )}
          </header>
          <div ref={content} className="flex min-w-0 flex-col gap-4">
            <ThingTitleProvider value={setTitle}>
              <ThingActiveProvider value={active}>
                <ThingContentProvider value={content}>
                  <UnsavedWorkProvider value={tellUnsaved}>
                    <CardBoundary>
                      <CardContent card={card} size={full ? "full" : "card"} />
                    </CardBoundary>
                  </UnsavedWorkProvider>
                </ThingContentProvider>
              </ThingActiveProvider>
            </ThingTitleProvider>
          </div>
        </section>,
        node
      )}
    </>
  )
}
