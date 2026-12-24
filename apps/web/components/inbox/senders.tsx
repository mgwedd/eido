"use client"

import Link from "next/link"
import * as React from "react"
import { ChevronRight } from "lucide-react"
import type {
  CoreApiCatchUpExample,
  CoreApiCatchUpGroup,
  CoreApiCatchUpMessages,
  CoreApiCatchUpSender,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { SELECT } from "@/components/inbox/change-sentence"
import { goToUnlock } from "@/components/inbox/use-inbox"
import { OutcomeLine } from "@/components/trace-lines"
import { loadGroup } from "@/lib/inbox/api"
import { count } from "@/lib/inbox/words"
import { buildViewerUrl } from "@/lib/viewer-url"

const day = (date: string): string => {
  const at = new Date(date)
  return Number.isNaN(at.getTime())
    ? ""
    : new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        ...(at.getFullYear() === new Date().getFullYear()
          ? {}
          : { year: "numeric" }),
      }).format(at)
}

/** One message: its subject opens it. */
export function MessageRow({
  message,
  from,
}: {
  message: CoreApiCatchUpExample
  /** Say who sent it, where the list is not one sender's. */
  from?: boolean
}) {
  return (
    <li>
      <Link
        href={buildViewerUrl(message.documentId)}
        className="flex min-h-11 items-center justify-between gap-3 text-sm hover:underline"
      >
        <span className="min-w-0 truncate">
          <bdi>{message.subject || "No subject"}</bdi>
          {from && message.from ? (
            <span className="text-muted-foreground">
              {" "}
              <bdi>{message.from}</bdi>
            </span>
          ) : null}
        </span>
        {message.date === null ? null : (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {day(message.date)}
          </span>
        )}
      </Link>
    </li>
  )
}

type Pages = {
  loaded: CoreApiCatchUpMessages[]
  status: "idle" | "loading" | "failed"
}

/** Pages of a group, read one at a time when asked for. */
function usePages(group: string, sender?: string) {
  const [pages, setPages] = React.useState<Pages>({
    loaded: [],
    status: "idle",
  })
  const reading = React.useRef<AbortController>(null)
  React.useEffect(() => () => reading.current?.abort(), [])

  const more = async (offset = 0) => {
    reading.current?.abort()
    const controller = new AbortController()
    reading.current = controller
    setPages((current) => ({ ...current, status: "loading" }))
    const result = await loadGroup(group, { sender, offset }, controller.signal)
    if (controller.signal.aborted) return
    if (!result.ok && result.reason === "signed_out") return goToUnlock()
    setPages((current) =>
      result.ok
        ? { loaded: [...current.loaded, result.value], status: "idle" }
        : { ...current, status: "failed" }
    )
  }
  return { ...pages, next: pages.loaded.at(-1)?.next ?? null, more }
}

function MoreButton({
  status,
  onClick,
  children,
}: {
  status: Pages["status"]
  onClick: () => void
  children: string
}) {
  return (
    <>
      {status === "failed" ? (
        <OutcomeLine role="alert">Could not load more.</OutcomeLine>
      ) : null}
      <Button
        variant="ghost"
        className="min-h-11 self-start px-2"
        disabled={status === "loading"}
        onClick={onClick}
      >
        {status === "loading"
          ? "Loading…"
          : status === "failed"
            ? "Retry"
            : children}
      </Button>
    </>
  )
}

function SenderMessages({ group, sender }: { group: string; sender: string }) {
  const { loaded, status, next, more } = usePages(group, sender)
  const first = React.useRef(more)
  React.useEffect(() => {
    void first.current()
  }, [])
  return (
    <div className="flex flex-col pb-2 pl-6">
      <ul className="flex flex-col divide-y">
        {loaded
          .flatMap(({ messages }) => messages)
          .map((message) => (
            <MessageRow key={message.documentId} message={message} />
          ))}
      </ul>
      {status !== "idle" || next !== null ? (
        <MoreButton
          status={status}
          onClick={() => void more(next ?? undefined)}
        >
          More
        </MoreButton>
      ) : null}
    </div>
  )
}

/** Where a sender went: `null` keeps its mail in the inbox. */
type Move = { sender: CoreApiCatchUpSender; index: number; to: string | null }

function SenderRow({
  sender,
  group,
  moved,
  targets,
  disabled,
  onMove,
  onUndo,
}: {
  sender: CoreApiCatchUpSender
  group: CoreApiCatchUpGroup
  moved: Move | undefined
  /** The groups it can go to; undefined where the only choice is to keep it. */
  targets: readonly CoreApiCatchUpGroup[] | undefined
  disabled: boolean
  onMove: (to: string | null) => void
  onUndo: () => void
}) {
  const [open, setOpen] = React.useState(false)
  const name = sender.name ?? sender.address
  const undo = React.useRef<HTMLButtonElement>(null)
  // The button that was pressed is gone: its Undo takes the focus.
  const isMoved = moved !== undefined
  const wasMoved = React.useRef(isMoved)
  React.useEffect(() => {
    if (isMoved && !wasMoved.current) undo.current?.focus()
    wasMoved.current = isMoved
  }, [isMoved])

  return (
    <li>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex items-center gap-2">
          <CollapsibleTrigger className="group/sender flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-lg py-1.5 text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/30">
            <ChevronRight
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open/sender:rotate-90 motion-reduce:transition-none"
            />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">
                <bdi>{name}</bdi>
              </span>
              {sender.name !== null || sender.why === "model" ? (
                <span className="truncate text-xs text-muted-foreground">
                  {sender.why === "model" ? "eido's guess" : null}
                  {sender.why === "model" && sender.name !== null ? " · " : ""}
                  {sender.name === null ? null : <bdi>{sender.address}</bdi>}
                </span>
              ) : null}
            </span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {count(sender.count)}
            </span>
          </CollapsibleTrigger>
          {moved !== undefined ? (
            <span className="flex shrink-0 items-center gap-1 text-sm">
              <span role="status" className="text-muted-foreground">
                {moved.to === null
                  ? "Kept"
                  : `In ${targets?.find(({ id }) => id === moved.to)?.name ?? "another group"}`}
              </span>
              <Button
                ref={undo}
                variant="ghost"
                className="min-h-11 px-2"
                disabled={disabled}
                aria-label={`Undo: ${name}`}
                onClick={onUndo}
              >
                Undo
              </Button>
            </span>
          ) : targets === undefined ? (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={disabled}
              aria-label={`Keep ${name} in the inbox`}
              onClick={() => onMove(null)}
            >
              Keep
            </Button>
          ) : targets.length === 0 ? null : (
            <NativeSelect
              className={`${SELECT} w-28 shrink-0`}
              aria-label={`Move ${name} to a group`}
              disabled={disabled}
              value=""
              onChange={({ target: { value } }) => onMove(value)}
            >
              <NativeSelectOption value="" disabled>
                Move
              </NativeSelectOption>
              {targets.map(({ id, name: target }) => (
                <NativeSelectOption key={id} value={id}>
                  {target}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </div>
        <CollapsibleContent>
          {open ? (
            <SenderMessages group={group.id} sender={sender.address} />
          ) : null}
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
}

/** The rows with every sender moved from here put back in its place, so none jumps away. */
function withMoved(
  senders: readonly CoreApiCatchUpSender[],
  moves: readonly Move[]
): CoreApiCatchUpSender[] {
  const rows = senders.filter(
    ({ address }) => !moves.some((move) => move.sender.address === address)
  )
  for (const { sender, index } of [...moves].sort((a, b) => a.index - b.index))
    rows.splice(index, 0, sender)
  return rows
}

/** Who the group's mail is from. The biggest five first, the rest a hundred at a time. */
export function Senders({
  group,
  targets,
  disabled,
  onMove,
}: {
  group: CoreApiCatchUpGroup
  targets: readonly CoreApiCatchUpGroup[] | undefined
  disabled: boolean
  /** Saves where a sender's mail goes. False when it was not saved. */
  onMove: (address: string, to: string | null) => Promise<boolean>
}) {
  const [moves, setMoves] = React.useState<readonly Move[]>([])
  const { loaded, status, next, more } = usePages(group.id)
  const all = loaded.length > 0
  const senders = all ? loaded.flatMap((page) => page.senders) : group.senders
  const rows = withMoved(senders, moves)

  const without = (address: string) => (current: readonly Move[]) =>
    current.filter((move) => move.sender.address !== address)

  const move = async (
    sender: CoreApiCatchUpSender,
    index: number,
    to: string | null
  ) => {
    setMoves((current) => [...current, { sender, index, to }])
    if (!(await onMove(sender.address, to))) setMoves(without(sender.address))
  }
  const undo = async (made: Move) => {
    setMoves(without(made.sender.address))
    if (!(await onMove(made.sender.address, group.id)))
      setMoves((current) => [...current, made])
  }

  // A sender that was moved is no longer counted by core, so the next page starts that much sooner.
  const offset = next === null ? 0 : Math.max(0, next - moves.length)
  const rest = group.senderCount - senders.length
  return (
    <div className="flex flex-col">
      <ul aria-label={`Senders in ${group.name}`} className="divide-y">
        {rows.map((sender, index) => {
          const moved = moves.find(
            (made) => made.sender.address === sender.address
          )
          return (
            <SenderRow
              key={sender.address}
              sender={sender}
              group={group}
              moved={moved}
              targets={targets}
              disabled={disabled}
              onMove={(to) => void move(sender, index, to)}
              onUndo={() => {
                if (moved !== undefined) void undo(moved)
              }}
            />
          )
        })}
      </ul>
      {!all && rest > 0 ? (
        <MoreButton status={status} onClick={() => void more()}>
          {`All ${count(group.senderCount)} senders`}
        </MoreButton>
      ) : null}
      {all && next !== null ? (
        <MoreButton status={status} onClick={() => void more(offset)}>
          More senders
        </MoreButton>
      ) : null}
    </div>
  )
}
