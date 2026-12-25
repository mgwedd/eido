"use client"

import * as React from "react"
import { ChevronRight, File as FileIcon } from "lucide-react"

import type { GateApprovalAbout, GateIntentHistory } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Skeleton } from "@eido/ui/components/skeleton"
import { Exact } from "@/components/exact"
import { QueueContextUsed } from "@/components/queue-context-used"
import { useOpenThing } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import { aboutOf, withoutNotes } from "@/lib/approval/about"
import { shortHash } from "@/lib/approval/challenge"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { waitsBecause } from "@/lib/queue/acts"
import { loadHistory } from "@/lib/queue/api"
import { historyRows, type CardField, type CardFile } from "@/lib/queue/card"
import type { ChoiceSource } from "@/lib/queue/edit"
import { fileSize, foldList, foldText } from "@/lib/queue/fold"
import { loadChoices, type ChoiceLoad } from "@/lib/queue/edit-choices"
import { NO_TODOS, type ThingsTodos } from "@/lib/queue/todos"
import { exact } from "@/lib/replies/plain"

/** The session ended: sign in again and come back to this page. */
export function goToUnlock() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

/** How much room there is: full size shows long texts whole, a card can open full size. */
const RoomContext = React.createContext<{
  whole: boolean
  openFull?: () => void
}>({ whole: false })
export const RoomProvider = RoomContext.Provider

type FoldMap = ReadonlyMap<string, string>
type SetFold = (id: string, text: string | null) => void

const FoldsContext = React.createContext<FoldMap>(new Map())
const SetFoldContext = React.createContext<SetFold>(() => undefined)

/**
 * Around everything one passkey signs. What is folded inside says how much it holds, and
 * `NotShown` repeats it beside the button, so nothing is signed unseen without saying so.
 */
export function Folds({ children }: { children: React.ReactNode }) {
  const [folds, setFolds] = React.useState<FoldMap>(() => new Map())
  const setFold = React.useCallback<SetFold>((id, text) => {
    setFolds((current) => {
      const next = new Map(current)
      if (text === null) next.delete(id)
      else next.set(id, text)
      return next
    })
  }, [])
  return (
    <SetFoldContext.Provider value={setFold}>
      <FoldsContext.Provider value={folds}>{children}</FoldsContext.Provider>
    </SetFoldContext.Provider>
  )
}

/** Says beside the button that `text` is folded away now; null when all of it is on screen. */
export function useFolded(text: string | null): void {
  const id = React.useId()
  const setFold = React.useContext(SetFoldContext)
  React.useEffect(() => {
    if (text === null) return
    setFold(id, text)
    return () => setFold(id, null)
  }, [id, text, setFold])
}

/**
 * "Not shown above: Message, 12 more lines". Nothing when everything is on screen. It is the one
 * place that counts, since it stands beside the button; a fold only offers to show the rest.
 */
export function NotShown() {
  const folds = [...React.useContext(FoldsContext).values()]
  if (folds.length === 0) return null
  return (
    <p data-slot="not-shown" className="text-sm text-muted-foreground">
      Not shown above: {folds.join("; ")}
    </p>
  )
}

/** Opens a fold, or closes it. */
function FoldButton({
  label,
  open,
  onToggle,
}: {
  label: string
  open: boolean
  onToggle: () => void
}) {
  const says = open ? "Show less" : "Show all"
  return (
    <Button
      type="button"
      variant="ghost"
      className="-ml-3 min-h-11 self-start text-muted-foreground @md:pointer-fine:min-h-8"
      aria-expanded={open}
      aria-label={`${says}: ${label}`}
      onClick={onToggle}
    >
      {says}
    </Button>
  )
}

/** A text exactly as it will be sent: the first lines, then how much more there is. */
function LongText({ label, text }: { label: string; text: string }) {
  const { whole, openFull } = React.useContext(RoomContext)
  // Until the owner folds or opens it, it goes by the size the card has now.
  const [chosen, setChosen] = React.useState<boolean>()
  const open = chosen ?? whole
  const shown = exact(text)
  const fold = foldText(shown)
  const folded = fold !== null && !open
  useFolded(folded ? `${label}, ${fold.rest}` : null)
  return (
    <section aria-label={label} className="flex min-w-0 flex-col gap-1">
      {label === "Message" ? null : (
        <p aria-hidden className="text-sm text-muted-foreground">
          {label}
        </p>
      )}
      <div className="flex flex-col rounded-xl bg-muted/50 px-3.5 py-3 text-base">
        <p data-slot="long-text" className="break-words whitespace-pre-wrap">
          <bdi>{folded ? fold.head : shown}</bdi>
        </p>
        {fold === null ? null : (
          <div className="flex flex-wrap items-center gap-x-4">
            <FoldButton
              label={label}
              open={open}
              onToggle={() => setChosen(!open)}
            />
            {openFull === undefined || open ? null : (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 text-muted-foreground @md:pointer-fine:min-h-8"
                onClick={openFull}
              >
                Full size
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  )
}

/** One line each, folded past five. */
function ItemList({
  label,
  items,
}: {
  label: string
  items: readonly string[]
}) {
  const [open, setOpen] = React.useState(false)
  const fold = foldList(items)
  const folded = fold !== null && !open
  useFolded(folded ? `${label}, ${fold.rest}` : null)
  return (
    <div className="flex flex-col">
      <ul className="flex flex-col">
        {(folded ? fold.head : items).map((item, index) => (
          <li key={`${item}-${String(index)}`} className="break-words">
            <Exact>{item}</Exact>
          </li>
        ))}
      </ul>
      {fold === null ? null : (
        <FoldButton
          label={label}
          open={open}
          onToggle={() => setOpen((value) => !value)}
        />
      )}
    </div>
  )
}

/** Every file that goes with it: name, type and size, and a way to look at the ones eido holds. */
function Files({ files, to }: { files: readonly CardFile[]; to?: string }) {
  const openThing = useOpenThing()
  const one = files.length === 1
  return (
    <section aria-label="Files" className="flex flex-col">
      <ThingRows>
        {files.map((file, index) => {
          const { documentId } = file
          return (
            <li key={`${file.name}-${String(index)}`}>
              <ThingRow
                mark={
                  <FileIcon
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                }
                title={<Exact>{file.name}</Exact>}
                detail={
                  file.mime === undefined &&
                  file.size === undefined ? undefined : (
                    <Exact>
                      {[
                        file.mime,
                        file.size === undefined
                          ? undefined
                          : fileSize(file.size),
                      ]
                        .filter((part) => part !== undefined)
                        .join(", ")}
                    </Exact>
                  )
                }
              >
                {documentId === undefined ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 @md:pointer-fine:min-h-9"
                    aria-label={`Look at ${exact(file.name)}`}
                    onClick={() => openThing("document", { id: documentId })}
                  >
                    Look
                  </Button>
                )}
              </ThingRow>
            </li>
          )
        })}
      </ThingRows>
      {to === undefined ? null : (
        <p className="text-sm text-muted-foreground">
          {one
            ? "1 file leaves your Mac"
            : `${String(files.length)} files leave your Mac`}
          , to <Exact>{to}</Exact>
        </p>
      )}
    </section>
  )
}

/** A calendar or list by name; its id when core cannot name it. */
function TargetName({ source, id }: { source: ChoiceSource; id: string }) {
  const [load, setLoad] = React.useState<ChoiceLoad>({ status: "loading" })
  React.useEffect(() => {
    const controller = new AbortController()
    void loadChoices({ source }, controller.signal).then((next) => {
      if (!controller.signal.aborted) setLoad(next)
    })
    return () => controller.abort()
  }, [source])
  if (load.status === "loading")
    return <Skeleton className="h-5 w-32" aria-label="Loading name" />
  const named =
    load.status === "ready"
      ? load.options.find((option) => option.value === id)?.label
      : undefined
  return <Exact>{named || id}</Exact>
}

/** What Things calls the to-do behind an id; nothing when Things has no name for it. */
function TodoName({ name }: { name: string | undefined }) {
  if (!name) return null
  return (
    <span data-todo-name className="mt-1 block">
      <span className="font-medium">
        <Exact>{name}</Exact>
      </span>
      <span className="block text-xs text-muted-foreground">
        Its name in Things now · not part of what you sign
      </span>
    </span>
  )
}

/** One label and value, as every approval's facts stand. A plain text is shown as it is signed. */
export function Fact({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <>
      <dt className="text-muted-foreground">{exact(label)}</dt>
      <dd className="min-w-0 break-words">
        {typeof children === "string" ? <Exact>{children}</Exact> : children}
      </dd>
    </>
  )
}

export function Facts({ children }: { children: React.ReactNode }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm @md:text-base">
      {children}
    </dl>
  )
}

/**
 * The payload the passkey signs: its short fields as labelled facts, then its files, then its texts.
 * The name of a to-do and a remark on a date are not in it, and say so or stand apart.
 */
export function PayloadFields({
  fields,
  todos = NO_TODOS,
  to,
}: {
  fields: readonly CardField[]
  todos?: ThingsTodos
  /** Who the files go to, when they leave the Mac. */
  to?: string
}) {
  const short = fields.filter(
    (field) => field.block !== true && field.files === undefined
  )
  return (
    <>
      {short.length === 0 ? null : (
        <Facts>
          {short.map((field, index) => (
            <Fact key={`${field.label}-${String(index)}`} label={field.label}>
              {field.items ? (
                <ItemList label={field.label} items={field.items} />
              ) : field.source ? (
                <TargetName source={field.source} id={field.value} />
              ) : (
                <Exact>{field.value}</Exact>
              )}
              {field.todo ? (
                <TodoName name={todos.get(field.value)?.title} />
              ) : null}
              {field.remark ? (
                <span className="block text-sm text-destructive">
                  {field.remark}
                </span>
              ) : null}
            </Fact>
          ))}
        </Facts>
      )}
      {fields.map((field, index) =>
        field.files ? (
          <Files key={`files-${String(index)}`} files={field.files} to={to} />
        ) : field.block ? (
          <LongText
            key={`${field.label}-${String(index)}`}
            label={field.label}
            text={field.value}
          />
        ) : null
      )}
    </>
  )
}

const localTime = (iso: string) =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso))

type HistoryState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; history: GateIntentHistory }

/** What the gate recorded about it, read when the owner opens the fold it stands in. */
function HistoryList({
  intentId,
  editedFrom,
}: {
  intentId: string
  /** The id of the intent this one replaced, when it was created by an edit. */
  editedFrom?: string
}) {
  const [state, setState] = React.useState<HistoryState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadHistory(intentId, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (!result.ok && result.status === 401) return goToUnlock()
      setState(
        result.ok
          ? { status: "ready", history: result.value }
          : { status: "error" }
      )
    })
    return () => controller.abort()
  }, [intentId, attempt])

  if (state.status === "loading")
    return <RunningLine label="Loading history…" />
  if (state.status === "error")
    return (
      <div className="flex flex-col items-start gap-2">
        <OutcomeLine role="alert">Couldn&apos;t load the history.</OutcomeLine>
        <Button
          variant="outline"
          className="min-h-11 @md:pointer-fine:min-h-8"
          onClick={() => {
            setState({ status: "loading" })
            setAttempt((n) => n + 1)
          }}
        >
          Try again
        </Button>
      </div>
    )
  const rows = historyRows(state.history, localTime, editedFrom)
  if (rows.length === 0) return "None"
  return (
    <ol className="flex flex-col gap-1">
      {rows.map((row) => (
        <li key={row.key} className="flex flex-col">
          <span>
            <time dateTime={row.iso} title={row.iso}>
              {row.time}
            </time>
            {" · "}
            {row.change}
            {" · "}
            {row.actor}
          </span>
          {row.reason ? (
            <span className="text-muted-foreground">{row.reason}</span>
          ) : null}
        </li>
      ))}
    </ol>
  )
}

/** What the fold under an approval is made from: the gate's prepared approval. */
export type DetailsOf = {
  intentId: string
  kind: string
  payloadHash: string
  documentIds: readonly string[]
  rationale?: string
  rationaleFrom?: "gate"
  editedFrom?: string
  about?: GateApprovalAbout
}

/**
 * Who asked, why it waits and what it was based on, folded under the action. None of it is part of
 * what is signed: a model's note is called one, and the gate's own note is the reason it waits.
 */
export function AskedBy({
  summary,
  of,
}: {
  /** "Claude asked, Today, 9:12 AM". */
  summary: string
  of: DetailsOf
}) {
  const said =
    of.rationale === undefined
      ? undefined
      : withoutNotes(of.rationale, aboutOf(of)) || undefined
  const gateNote = of.rationaleFrom === "gate" ? said : undefined
  return (
    <Collapsible className="flex flex-col gap-2">
      <CollapsibleTrigger className="group/asked flex min-h-11 items-center gap-1 self-start rounded-lg text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30 @md:pointer-fine:min-h-8">
        {summary}
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 transition-transform group-aria-expanded/asked:rotate-90 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Facts>
          <Fact label="Waits because">{gateNote ?? waitsBecause(of.kind)}</Fact>
          {said !== undefined && gateNote === undefined ? (
            <Fact label="Model's note">
              <span className="whitespace-pre-wrap">
                <Exact>{said}</Exact>
              </span>
              <span className="block text-sm text-muted-foreground">
                Not part of what you sign
              </span>
            </Fact>
          ) : null}
          {of.documentIds.length === 0 ? null : (
            <Fact label="Based on">
              <QueueContextUsed documentIds={of.documentIds} />
            </Fact>
          )}
          <Fact label="History">
            <HistoryList intentId={of.intentId} editedFrom={of.editedFrom} />
          </Fact>
          <Fact label="Hash">
            <code title={of.payloadHash}>{shortHash(of.payloadHash)}</code>
          </Fact>
        </Facts>
      </CollapsibleContent>
    </Collapsible>
  )
}
