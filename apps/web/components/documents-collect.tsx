"use client"

import {
  Check,
  ChevronRight,
  FileText,
  FolderPlus,
  Info,
  Search,
  XCircle,
} from "lucide-react"
import Link from "next/link"
import * as React from "react"
import { Alert, AlertAction, AlertDescription } from "@eido/ui/components/alert"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Card, CardContent, CardTitle } from "@eido/ui/components/card"
import { Input } from "@eido/ui/components/input"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import {
  addDocuments,
  createCollection,
  documentCount,
  loadCollections,
  startThread,
  type Collection,
} from "@/lib/collections"
import { formatDocumentDate } from "@/lib/documents"

const ADD_FAILED = "Couldn't add documents. Nothing changed."

type Step =
  | { kind: "choice" }
  | { kind: "start"; taken: boolean }
  | { kind: "picker" }
  | { kind: "working"; message: string }
  | { kind: "stored" }
  | { kind: "added"; collection: Collection; count: number }
  | { kind: "error"; retry: () => void }
  | { kind: "closed" }

type Picker =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; collections: Collection[]; selected: string | null }

export interface DocumentsCollectProps {
  /** The documents of the finished batch, by sha256, each once. */
  sha256s: readonly string[]
  /** Called with the new thread's id once it exists; the page then opens it in Ask. */
  onOpenThread: (conversationId: string) => void
}

function Option({
  icon,
  title,
  detail,
  onClick,
}: {
  icon: React.ReactNode
  title: string
  detail: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-11 w-full items-center gap-3 rounded-xl border border-border px-3 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
      >
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <b className="font-medium text-foreground">{title}</b>
        <span className="text-xs text-muted-foreground">{detail}</span>
      </span>
      <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
    </button>
  )
}

function Actions({ children }: { children: React.ReactNode }) {
  return <div className="flex justify-end gap-2">{children}</div>
}

function Working({ message }: { message: string }) {
  return (
    <div role="status" className="flex flex-col gap-2">
      <span className="text-sm">{message}</span>
      <Skeleton className="h-4 w-3/5" />
    </div>
  )
}

function Outcome({
  message,
  action,
}: {
  message: string
  action?: React.ReactNode
}) {
  return (
    <Alert role="none">
      <Info aria-hidden />
      <AlertDescription role="status" className="text-foreground">
        <b className="font-medium">{message}</b>
      </AlertDescription>
      {action === undefined ? null : <AlertAction>{action}</AlertAction>}
    </Alert>
  )
}

function Failure({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  return (
    <Alert role="none" variant="destructive">
      <XCircle aria-hidden />
      <AlertDescription role="alert" className="text-destructive">
        <b className="font-medium">{message}</b>
      </AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </AlertAction>
    </Alert>
  )
}

function CollectionOptions({
  picker,
  onSelect,
}: {
  picker: Extract<Picker, { kind: "ready" }>
  onSelect: (id: string) => void
}) {
  return (
    <div
      role="listbox"
      aria-label="Collections"
      className="flex flex-col divide-y divide-border"
    >
      {picker.collections.map((collection) => {
        const selected = picker.selected === collection.id
        return (
          <div
            key={collection.id}
            role="option"
            aria-selected={selected}
            tabIndex={0}
            onClick={() => onSelect(collection.id)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                onSelect(collection.id)
              }
            }}
            className={cn(
              "flex min-h-11 cursor-pointer items-center gap-3 px-1 py-2.5 outline-none focus-visible:bg-muted/40",
              selected && "bg-muted/30"
            )}
          >
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-foreground">
                {collection.name}
              </span>
              <span className="text-xs text-muted-foreground">
                {documentCount(collection.documentCount)} ·{" "}
                {formatDocumentDate(collection.createdAt)}
              </span>
            </span>
            {selected ? (
              <Check aria-hidden className="size-4 text-foreground" />
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/** What to do with the documents a batch just stored: leave them, start an Ask thread on them, or add them to a collection. */
export function DocumentsCollect({
  sha256s,
  onOpenThread,
}: DocumentsCollectProps) {
  const total = sha256s.length
  const [step, setStep] = React.useState<Step>({ kind: "choice" })
  const [name, setName] = React.useState("")
  const [picker, setPicker] = React.useState<Picker>({ kind: "loading" })
  const mounted = React.useRef(true)
  const loading = React.useRef<AbortController | null>(null)
  // A thread's collection is made once; a retry after a later step failed reuses it.
  const created = React.useRef<Collection | null>(null)

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      loading.current?.abort()
    }
  }, [])

  const openPicker = () => {
    loading.current?.abort()
    const controller = new AbortController()
    loading.current = controller
    setPicker({ kind: "loading" })
    setStep({ kind: "picker" })
    void loadCollections(controller.signal).then((collections) => {
      if (!mounted.current || controller.signal.aborted) return
      setPicker(
        collections === null
          ? { kind: "failed" }
          : { kind: "ready", collections, selected: null }
      )
    })
  }

  const startWith = async (title: string) => {
    setStep({ kind: "working", message: "Starting thread…" })
    const retry = () => void startWith(title)
    if (created.current === null) {
      const result = await createCollection(title)
      if (!mounted.current) return
      if (result.status === "name_taken") {
        setStep({ kind: "start", taken: true })
        return
      }
      if (result.status === "failed") {
        setStep({ kind: "error", retry })
        return
      }
      created.current = result.collection
    }
    const collection = created.current
    const added = await addDocuments(collection.id, sha256s)
    if (!mounted.current) return
    const threadId = added ? await startThread(collection.id, title) : null
    if (!mounted.current) return
    if (threadId === null) {
      setStep({ kind: "error", retry })
      return
    }
    onOpenThread(threadId)
  }

  const addTo = async (collection: Collection) => {
    setStep({
      kind: "working",
      message: `Adding ${documentCount(total)}…`,
    })
    const added = await addDocuments(collection.id, sha256s)
    if (!mounted.current) return
    setStep(
      added
        ? { kind: "added", collection, count: total }
        : { kind: "error", retry: () => void addTo(collection) }
    )
  }

  if (step.kind === "closed") return null

  const trimmed = name.trim()
  return (
    <Card size="sm" aria-label="What to do with these documents">
      <CardContent className="flex flex-col gap-3">
        {step.kind === "choice" ? (
          <>
            <CardTitle>{documentCount(total)} ready</CardTitle>
            <Option
              icon={<FileText className="size-4" />}
              title="Store for later"
              detail="Keep them in Documents."
              onClick={() => setStep({ kind: "stored" })}
            />
            <Option
              icon={<Search className="size-4" />}
              title="Start an Ask thread"
              detail="Ask about only these documents."
              onClick={() => setStep({ kind: "start", taken: false })}
            />
            <Option
              icon={<FolderPlus className="size-4" />}
              title="Add to a collection"
              detail="Put them with documents you already grouped."
              onClick={openPicker}
            />
          </>
        ) : null}

        {step.kind === "start" ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (trimmed !== "") void startWith(trimmed)
            }}
          >
            <CardTitle>Start an Ask thread</CardTitle>
            <label className="flex flex-col gap-1.5">
              <span className="text-sm text-muted-foreground">
                Collection name
              </span>
              <Input
                aria-label="Collection name"
                value={name}
                maxLength={100}
                aria-invalid={step.taken}
                onChange={(event) => {
                  setName(event.currentTarget.value)
                  if (step.taken) setStep({ kind: "start", taken: false })
                }}
                className="min-h-11 md:min-h-9"
              />
            </label>
            {step.taken ? (
              <Alert role="none" variant="destructive">
                <XCircle aria-hidden />
                <AlertDescription role="alert" className="text-destructive">
                  <b className="font-medium">
                    A collection named {trimmed} already exists.
                  </b>
                </AlertDescription>
              </Alert>
            ) : null}
            <Actions>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setStep({ kind: "choice" })}
                className="min-h-11 md:min-h-9"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={trimmed === ""}
                className="min-h-11 md:min-h-9"
              >
                Start thread
              </Button>
            </Actions>
          </form>
        ) : null}

        {step.kind === "picker" ? (
          <>
            <CardTitle>Add to a collection</CardTitle>
            {picker.kind === "loading" ? (
              <div aria-busy="true" className="flex flex-col gap-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : null}
            {picker.kind === "failed" ? (
              <Failure message={ADD_FAILED} onRetry={openPicker} />
            ) : null}
            {picker.kind === "ready" && picker.collections.length === 0 ? (
              <div
                role="status"
                className="flex flex-col items-center gap-1 py-5 text-center"
              >
                <b className="font-medium">No collections yet</b>{" "}
                <span className="text-sm text-muted-foreground">
                  Start an Ask thread to create one.
                </span>
              </div>
            ) : null}
            {picker.kind === "ready" && picker.collections.length > 0 ? (
              <CollectionOptions
                picker={picker}
                onSelect={(id) => setPicker({ ...picker, selected: id })}
              />
            ) : null}
            <Actions>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setStep({ kind: "choice" })}
                className="min-h-11 md:min-h-9"
              >
                Cancel
              </Button>
              {picker.kind === "ready" && picker.collections.length > 0 ? (
                <Button
                  type="button"
                  disabled={picker.selected === null}
                  onClick={() => {
                    const chosen = picker.collections.find(
                      (collection) => collection.id === picker.selected
                    )
                    if (chosen !== undefined) void addTo(chosen)
                  }}
                  className="min-h-11 md:min-h-9"
                >
                  Add {documentCount(total)}
                </Button>
              ) : null}
            </Actions>
          </>
        ) : null}

        {step.kind === "working" ? <Working message={step.message} /> : null}

        {step.kind === "stored" ? (
          <Outcome
            message={`Stored ${documentCount(total)}.`}
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => setStep({ kind: "closed" })}
              >
                Back to Documents
              </Button>
            }
          />
        ) : null}

        {step.kind === "added" ? (
          <Outcome
            message={`Added ${documentCount(step.count)} to ${step.collection.name}.`}
            action={
              <Link
                href={`/documents/collections?collection=${encodeURIComponent(step.collection.id)}`}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                Open collection
              </Link>
            }
          />
        ) : null}

        {step.kind === "error" ? (
          <Failure message={ADD_FAILED} onRetry={step.retry} />
        ) : null}
      </CardContent>
    </Card>
  )
}
