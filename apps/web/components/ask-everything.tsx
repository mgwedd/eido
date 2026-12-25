"use client"

import * as React from "react"
import {
  FileText,
  Keyboard,
  LogOut,
  MessageSquare,
  MessagesSquare,
  Search,
  type LucideIcon,
} from "lucide-react"

import { Dialog, DialogContent, DialogTitle } from "@eido/ui/components/dialog"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { cn } from "@eido/ui/lib/utils"
import { useSignOut } from "@/components/ask-chat"
import { ShortcutKeys } from "@/components/shortcuts-provider"
import { useServerFacts } from "@/components/things/server-facts"
import { useAccessReview } from "@/hooks/use-access-review"
import type { QueueCount } from "@/lib/queue/badge"
import {
  findThings,
  GROUP_TITLES,
  type ThingKind,
  type ThingParams,
} from "@/lib/things"

type Row = {
  id: string
  icon: LucideIcon
  title: string
  detail?: string
  keys?: readonly string[]
  run: () => void
}

type EverythingProps = {
  queue: QueueCount
  onOpen: (kind: ThingKind, params?: ThingParams) => void
  /** Sends the words as a question. */
  onAsk: (question: string) => void
  onLegend: () => void
  onDone: () => void
}

/** The rows for what is typed, by group; the list and the arrow keys read the same rows. */
function useRows(
  query: string,
  { queue, onOpen, onAsk, onLegend, onDone }: EverythingProps
): { title: string; rows: Row[] }[] {
  const { devPanel } = useServerFacts()
  // For as long as they wait, also once the line about them was put away.
  const defaults = useAccessReview() !== null
  const signOut = useSignOut()
  const words = query.trim()
  const then = (run: () => void) => () => {
    onDone()
    run()
  }
  const groups = findThings(words, devPanel).map(({ group, things }) => ({
    title: GROUP_TITLES[group],
    rows: things.map(({ kind, title, icon, key }): Row => ({
      id: kind,
      icon,
      title,
      ...(kind === "waiting" && queue.status === "ready" && queue.count > 0
        ? { detail: `${String(queue.count)} waiting` }
        : {}),
      ...(kind === "access" && defaults
        ? { detail: "New defaults to answer" }
        : {}),
      ...(key === undefined ? {} : { keys: ["g", key] }),
      run: then(() =>
        kind === "access" && defaults
          ? onOpen(kind, { review: "1" })
          : onOpen(kind)
      ),
    })),
  }))
  const doing = [
    {
      id: "legend",
      icon: Keyboard,
      title: "Keyboard shortcuts",
      keys: ["?"],
      run: then(onLegend),
    },
    {
      id: "sign-out",
      icon: LogOut,
      title: "Sign out",
      run: then(signOut),
    },
  ].filter(({ title }) => title.toLowerCase().includes(words.toLowerCase()))
  if (doing.length > 0) {
    const settings = groups.find(({ title }) => title === GROUP_TITLES.settings)
    if (settings === undefined)
      groups.push({ title: GROUP_TITLES.settings, rows: doing })
    else settings.rows.push(...doing)
  }
  if (words !== "")
    groups.push({
      title: "Ask",
      rows: [
        {
          id: "ask",
          icon: MessageSquare,
          title: `Ask eido: ${words}`,
          run: then(() => onAsk(words)),
        },
        {
          id: "documents",
          icon: FileText,
          title: `Search documents: ${words}`,
          run: then(() => onOpen("documents", { q: words })),
        },
        {
          id: "past",
          icon: MessagesSquare,
          title: `Search past chats: ${words}`,
          run: then(() => onOpen("chats", { search: words })),
        },
      ],
    })
  return groups
}

const optionId = (row: Row) => `everything-${row.id}`

function EverythingList(props: EverythingProps) {
  const [query, setQuery] = React.useState("")
  const [selected, setSelected] = React.useState(0)
  const groups = useRows(query, props)
  const rows = groups.flatMap((group) => group.rows)
  const current = rows[Math.min(selected, rows.length - 1)]
  const list = React.useRef<HTMLDivElement>(null)
  const move = (step: number) => {
    const next = (selected + step + rows.length) % rows.length
    setSelected(next)
    list.current
      ?.querySelectorAll('[role="option"]')
      [next]?.scrollIntoView({ block: "nearest" })
  }
  return (
    <>
      <InputGroup className="h-11 shrink-0">
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          role="combobox"
          aria-label="Find anything in eido"
          aria-expanded="true"
          aria-controls="everything-list"
          aria-activedescendant={current && optionId(current)}
          autoComplete="off"
          placeholder="Find"
          value={query}
          className="min-h-11 text-base md:text-base"
          onChange={(event) => {
            setQuery(event.target.value)
            setSelected(0)
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "ArrowDown") move(1)
            else if (event.key === "ArrowUp") move(-1)
            else if (event.key === "Enter") current?.run()
            else return
            event.preventDefault()
          }}
        />
      </InputGroup>
      <div
        ref={list}
        id="everything-list"
        role="listbox"
        aria-label="Everything"
        className="-mx-2 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain"
      >
        {groups.map((group) => (
          <div key={group.title} role="group" aria-label={group.title}>
            <h3
              aria-hidden
              className="px-2 pb-1 text-sm font-medium text-muted-foreground"
            >
              {group.title}
            </h3>
            {group.rows.map((row) => (
              // The field keeps the keyboard; the arrows move through these rows and Enter runs one.
              <div
                key={row.id}
                id={optionId(row)}
                role="option"
                aria-selected={row === current}
                className={cn(
                  "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 text-base",
                  row === current && "bg-muted"
                )}
                onPointerMove={() => setSelected(rows.indexOf(row))}
                onClick={row.run}
              >
                <row.icon
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 break-words">{row.title}</span>
                {row.detail !== undefined && (
                  <span className="text-sm text-wait">{row.detail}</span>
                )}
                {row.keys !== undefined && (
                  <span className="hidden pointer-fine:inline">
                    <ShortcutKeys keys={row.keys} />
                  </span>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
  )
}

/** Everything eido can show, one field to find it, and the way to ask instead. */
export function EverythingDialog({
  open,
  onOpenChange,
  ...props
}: Omit<EverythingProps, "onDone"> & {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  // A row that ran has opened a card, which takes the keyboard; closing with Esc gives it back.
  const ran = React.useRef(false)
  React.useEffect(() => {
    if (open) ran.current = false
  }, [open])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        finalFocus={() => !ran.current}
        className="flex h-dvh max-h-dvh max-w-full flex-col gap-4 rounded-none p-4 pt-[max(1rem,env(safe-area-inset-top))] sm:h-auto sm:max-h-[min(44rem,calc(100dvh-4rem))] sm:max-w-md sm:rounded-3xl sm:p-5"
      >
        <DialogTitle className="flex min-h-8 items-center text-lg font-semibold">
          Everything
        </DialogTitle>
        <EverythingList
          {...props}
          onDone={() => {
            ran.current = true
            onOpenChange(false)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
