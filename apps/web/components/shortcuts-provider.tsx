"use client"

import * as React from "react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@eido/ui/components/dialog"
import { Kbd, KbdGroup } from "@eido/ui/components/kbd"
import { useKeydown } from "@/hooks/use-keydown"
import {
  GO_KEYS,
  GO_TIMEOUT_MS,
  isShortcutEvent,
  legendGroups,
} from "@/lib/shortcuts"
import type { ThingKind } from "@/lib/things"

const LegendContext = React.createContext<() => void>(() => undefined)

/** Opens the shortcut legend from a control. */
function useOpenLegend(): () => void {
  return React.useContext(LegendContext)
}

function ShortcutKeys({ keys }: { keys: readonly string[] }) {
  return (
    <KbdGroup>
      {keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
    </KbdGroup>
  )
}

function ShortcutsLegend({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Inactive while you type in a field.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          {legendGroups().map((group) => (
            <section key={group.title} aria-label={group.title}>
              <h3 className="mb-2 text-xs font-semibold text-muted-foreground uppercase">
                {group.title}
              </h3>
              <dl className="flex flex-col gap-1.5 text-sm">
                {group.items.map((item) => (
                  <div
                    key={item.label}
                    className="flex items-center justify-between gap-3"
                  >
                    <dt>{item.label}</dt>
                    <dd>
                      <ShortcutKeys keys={item.keys} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** The keys that work anywhere in the chat: open a thing, Everything, the question box, the legend. */
function ShortcutsProvider({
  onOpen,
  onEverything,
  onFocusBox,
  children,
}: {
  onOpen: (kind: ThingKind) => void
  /** Opens Everything, or closes it when it is what is open. */
  onEverything: () => void
  onFocusBox: () => void
  children: React.ReactNode
}) {
  const [legendOpen, setLegendOpen] = React.useState(false)
  const pendingGo = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const openLegend = React.useCallback(() => setLegendOpen(true), [])

  const clearGo = () => {
    if (pendingGo.current !== null) clearTimeout(pendingGo.current)
    pendingGo.current = null
  }
  React.useEffect(() => clearGo, [])

  useKeydown((event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault()
      onEverything()
      return
    }
    if (!isShortcutEvent(event)) return
    if (pendingGo.current !== null) {
      clearGo()
      const target = GO_KEYS.find((go) => go.key === event.key)
      if (target) {
        event.preventDefault()
        onOpen(target.kind)
      }
      return
    }
    if (event.key === "g") {
      pendingGo.current = setTimeout(clearGo, GO_TIMEOUT_MS)
    } else if (event.key === "/") {
      event.preventDefault()
      onFocusBox()
    } else if (event.key === "?") {
      event.preventDefault()
      openLegend()
    }
  })

  return (
    <LegendContext.Provider value={openLegend}>
      {children}
      <ShortcutsLegend open={legendOpen} onOpenChange={setLegendOpen} />
    </LegendContext.Provider>
  )
}

export { ShortcutKeys, ShortcutsProvider, useOpenLegend }
