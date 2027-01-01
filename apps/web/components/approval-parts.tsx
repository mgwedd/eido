"use client"

import Link from "next/link"
import * as React from "react"
import { ChevronRight, CircleAlert, File as FileIcon } from "lucide-react"

import type { GateIntentHistory, GatePrepareApproval } from "@eido/schemas"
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
import { ReadProblem } from "@/components/day-section"
import { RunningLine } from "@/components/trace-lines"
import { formatDayTime, formatTimestamp, intentHref } from "@/lib/activity"
import { stepOf, type Asker } from "@/lib/activity-steps"
import { aboutOf } from "@/lib/approval/about"
import { shortHash } from "@/lib/approval/challenge"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { askerOf, loadsMore, waitsBecause } from "@/lib/queue/acts"
import { loadHistory } from "@/lib/queue/api"
import type { CardField, CardFile } from "@/lib/queue/card"
import type { ChoiceSource } from "@/lib/queue/edit"
import { fileSize, foldList, foldText } from "@/lib/queue/fold"
import { loadChoices, type ChoiceLoad } from "@/lib/queue/edit-choices"
import { NO_TODOS, type ThingsTodos } from "@/lib/queue/todos"
import { exact } from "@/lib/replies/plain"
import type { Piece } from "@/lib/word-diff"
import { cn } from "@eido/ui/lib/utils"

/** The session ended: sign in again and come back to this page. */
export function goToUnlock() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

/** Whether there is room for long texts whole, as at full size. */
const WholeContext = React.createContext(false)
export const WholeProvider = WholeContext.Provider

/**
 * Whether other approvals stand under the same button, so what is said beside it names which one it
 * is about.
 */
const SharedContext = React.createContext(false)
export const SharedProvider = SharedContext.Provider
export const useShared = (): boolean => React.useContext(SharedContext)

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

/** Whether anything one passkey signs is folded away now. */
export const useAnyFolded = (): boolean =>
  React.useContext(FoldsContext).size > 0

type ReportLoaded = (intentId: string, loaded: boolean) => void
const BodyLoadedContext = React.createContext<ReportLoaded>(() => undefined)
/** Around approval bodies: who hears that one has everything on screen. */
export const BodyLoadedProvider = BodyLoadedContext.Provider

/** Which bodies have all of it on screen. One that has said nothing yet does not. */
export function useBodiesLoaded() {
  const [loaded, setLoaded] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const report = React.useCallback<ReportLoaded>((intentId, now) => {
    setLoaded((current) => {
      const next = new Set(current)
      if (now) next.add(intentId)
      else next.delete(intentId)
      return next
    })
  }, [])
  return {
    report,
    isLoaded: ({ intentId, kind }: { intentId: string; kind: string }) =>
      !loadsMore(kind) || loaded.has(intentId),
  }
}

/** For a body that `loadsMore`: whether all that has to be seen before approving is on screen. */
export function useBodyLoaded(intentId: string, loaded: boolean): void {
  const report = React.useContext(BodyLoadedContext)
  React.useEffect(() => {
    report(intentId, loaded)
    return () => report(intentId, false)
  }, [report, intentId, loaded])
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

/** A text with the words that differ from another version marked, and everything unseen in it. */
export function Pieces({
  pieces,
  stopped = false,
}: {
  pieces: readonly Piece[]
  stopped?: boolean
}) {
  return (
    // Isolated, so a direction mark in the text cannot reorder what is around it.
    <bdi>
      {pieces.map((piece, at) =>
        piece.changed ? (
          <mark
            key={at}
            className={cn(
              "rounded-sm box-decoration-clone px-1 font-semibold",
              stopped
                ? "bg-destructive text-background"
                : "bg-border text-foreground"
            )}
          >
            {exact(piece.text)}
          </mark>
        ) : (
          <React.Fragment key={at}>{exact(piece.text)}</React.Fragment>
        )
      )}
    </bdi>
  )
}

const markedLength = (pieces: readonly Piece[]) =>
  pieces.reduce(
    (sum, { changed, text }) => sum + (changed ? text.length : 0),
    0
  )

/** A text exactly as it will be sent: the first lines, then how much more there is. */
export function FoldedText({
  label,
  pieces,
}: {
  label: string
  pieces: readonly Piece[]
}) {
  const whole = React.useContext(WholeContext)
  // Until the owner folds or opens it, it goes by the size the card has now.
  const [chosen, setChosen] = React.useState<boolean>()
  const shown = pieces.map((piece) => ({ ...piece, text: exact(piece.text) }))
  const fold = foldText(shown.map(({ text }) => text).join(""))
  let room = fold?.head.length ?? 0
  const head = shown.map((piece) => {
    const text = piece.text.slice(0, room)
    room -= text.length
    return { ...piece, text }
  })
  // What is marked is never what is folded away, unless the owner folds it.
  const open = chosen ?? (whole || markedLength(head) < markedLength(shown))
  const folded = fold !== null && !open
  useFolded(folded ? `${label}, ${fold.rest}` : null)
  return (
    <>
      <p data-slot="long-text" className="break-words whitespace-pre-wrap">
        <Pieces pieces={folded ? head.filter(({ text }) => text) : pieces} />
      </p>
      {fold === null ? null : (
        <FoldButton
          label={label}
          open={open}
          onToggle={() => setChosen(!open)}
        />
      )}
    </>
  )
}

/** The same in a box of its own, under its label. */
function LongText({ label, text }: { label: string; text: string }) {
  return (
    <section aria-label={label} className="flex min-w-0 flex-col gap-1">
      {label === "Message" ? null : (
        <p aria-hidden className="text-sm text-muted-foreground">
          {label}
        </p>
      )}
      <div className="flex flex-col rounded-xl bg-muted/50 px-3.5 py-3 text-base">
        <FoldedText label={label} pieces={[{ text, changed: false }]} />
      </div>
    </section>
  )
}

/** One line each, folded past five. */
function ItemList({
  label,
  items,
  notes = [],
}: {
  label: string
  items: readonly string[]
  notes?: CardField["notes"]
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
            {notes[index] === undefined ? null : (
              <span className="text-muted-foreground"> · {notes[index]}</span>
            )}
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
              {field.name === undefined ? null : (
                <>
                  <bdi className="font-medium">{field.name}</bdi>{" "}
                </>
              )}
              {field.items ? (
                <ItemList
                  label={field.label}
                  items={field.items}
                  notes={field.notes}
                />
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

type HistoryState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; history: GateIntentHistory }

/** What the gate recorded about it, read when the owner opens the fold it stands in. */
function HistoryList({
  intentId,
  asker,
  editedFrom,
}: {
  intentId: string
  asker: Asker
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
      <ReadProblem
        text="Couldn't load the history."
        onRetry={() => {
          setState({ status: "loading" })
          setAttempt((n) => n + 1)
        }}
      />
    )
  const { entries } = state.history
  if (entries.length === 0) return "None"
  return (
    <ol className="flex flex-col gap-1">
      {entries.map((entry, index) => {
        const { text, by, why } = stepOf(
          entry,
          index === entries.length - 1,
          asker
        )
        return (
          <li key={`${entry.at}-${String(index)}`}>
            {by === undefined ? text : `${text} by ${by}`}
            {", "}
            <time dateTime={entry.at} title={formatTimestamp(entry.at)}>
              {formatDayTime(entry.at)}
            </time>
            {why === undefined ? null : `. ${why}`}
            {index === 0 && editedFrom !== undefined ? (
              <>
                {". "}
                <Link
                  href={intentHref(editedFrom)}
                  className="underline underline-offset-4"
                >
                  What it replaced
                </Link>
              </>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}

/** What the fold under an approval is made from: the gate's prepared approval. */
export type DetailsOf = {
  intentId: string
  kind: string
  /** Undefined while it is not yet known what would be signed. */
  payloadHash: string | undefined
  documentIds: readonly string[]
  rationale?: string
  editedFrom?: string
} & Parameters<typeof askerOf>[0]

/** What the gate warns of before a signature. */
export function Warning({ text }: { text: string }) {
  return (
    <p
      data-slot="warning"
      className="flex items-start gap-2 text-sm font-medium text-destructive"
    >
      <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">
        <span className="sr-only">Warning: </span>
        <Exact>{text}</Exact>
      </span>
    </p>
  )
}

/**
 * Why it waits, in view over the action: the gate's own note whole, with each sentence that
 * warns marked, or what is so of every change of its kind, unless `ApprovalNotes` says what is so
 * of this one. A model's note is never here.
 */
export function WhyItWaits({
  of: { kind, about, rationale, rationaleFrom, warnings = [] },
}: {
  of: Pick<
    GatePrepareApproval,
    "kind" | "about" | "rationale" | "rationaleFrom" | "warnings"
  >
}) {
  const note =
    (rationaleFrom === "gate" ? rationale : undefined) ??
    (aboutOf({ about })?.notes?.some(({ warns }) => !warns)
      ? ""
      : waitsBecause(kind))
  const rest = warnings.reduceRight(
    (left, warning) =>
      left.endsWith(warning) ? left.slice(0, -warning.length).trimEnd() : left,
    note
  )
  if (rest === "" && warnings.length === 0) return null
  return (
    <div data-slot="why" className="flex flex-col gap-1.5 text-sm">
      {rest === "" ? null : (
        <p className="text-muted-foreground">
          <Exact>{rest}</Exact>
        </p>
      )}
      {warnings.map((warning) => (
        <Warning key={warning} text={warning} />
      ))}
    </div>
  )
}

/**
 * Who asked and what it was based on, folded under the action. None of it is part of what is
 * signed, and a model's note is called one.
 */
export function AskedBy({
  summary,
  of,
}: {
  /** "Claude asked, 9:12 AM". */
  summary: string
  of: DetailsOf
}) {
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
          {of.rationale !== undefined && of.rationaleFrom !== "gate" ? (
            <Fact label="Model's note">
              <span className="whitespace-pre-wrap">
                <Exact>{of.rationale}</Exact>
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
            <HistoryList
              intentId={of.intentId}
              asker={askerOf(of)}
              editedFrom={of.editedFrom}
            />
          </Fact>
          {of.payloadHash === undefined ? null : (
            <Fact label="Hash">
              <code title={of.payloadHash}>{shortHash(of.payloadHash)}</code>
            </Fact>
          )}
        </Facts>
      </CollapsibleContent>
    </Collapsible>
  )
}
