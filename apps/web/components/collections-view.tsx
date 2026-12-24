"use client"

import { ArrowLeft, ChevronRight, Folder, Info, XCircle } from "lucide-react"
import Link from "next/link"
import * as React from "react"
import { Alert, AlertAction, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import { CollectionDetail } from "@/components/collection-detail"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"
import {
  documentCount,
  loadCollections,
  type Collection,
} from "@/lib/collections"
import { formatDocumentDate } from "@/lib/documents"

const LOAD_FAILED = "Couldn't load collections."

type List =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; collections: Collection[] }

export interface CollectionsViewProps {
  /** The collection the URL names (`?collection=`), when there is one. */
  selectedId?: string
}

function CollectionRows({
  collections,
  selectedId,
}: {
  collections: Collection[]
  selectedId: string | undefined
}) {
  return (
    <Card size="sm" role="region" aria-label="Collections">
      <CardContent className="flex flex-col gap-1">
        {collections.map((collection) => {
          const selected = collection.id === selectedId
          return (
            <Link
              key={collection.id}
              href={`/documents/collections?collection=${encodeURIComponent(collection.id)}`}
              aria-current={selected ? "true" : undefined}
              className={cn(
                "flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 text-foreground outline-none hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50",
                selected && "bg-muted/60"
              )}
            >
              <span
                aria-hidden
                className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
              >
                <Folder className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate">{collection.name}</span>
                <span className="text-xs text-muted-foreground">
                  {documentCount(collection.documentCount)} ·{" "}
                  {formatDocumentDate(collection.createdAt)}
                </span>
              </span>
              <ChevronRight
                aria-hidden
                className="size-4 text-muted-foreground"
              />
            </Link>
          )
        })}
      </CardContent>
    </Card>
  )
}

/** The Collections page: the live collections beside the one the URL opens. */
export function CollectionsView({ selectedId }: CollectionsViewProps) {
  const [list, setList] = React.useState<List>({ kind: "loading" })
  const [archived, setArchived] = React.useState<Collection | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  useRetryOnReturn(list.kind === "failed", () => setAttempt((n) => n + 1))

  React.useEffect(() => {
    const controller = new AbortController()
    void loadCollections(controller.signal).then((collections) => {
      if (controller.signal.aborted) return
      setList(
        collections === null
          ? { kind: "failed" }
          : { kind: "ready", collections }
      )
    })
    return () => controller.abort()
  }, [attempt])

  const replace = (collection: Collection) =>
    setList((current) =>
      current.kind === "ready"
        ? {
            kind: "ready",
            collections: current.collections.map((candidate) =>
              candidate.id === collection.id ? collection : candidate
            ),
          }
        : current
    )

  const archive = (collection: Collection) => {
    setArchived(collection)
    setList((current) =>
      current.kind === "ready"
        ? {
            kind: "ready",
            collections: current.collections.filter(
              (candidate) => candidate.id !== collection.id
            ),
          }
        : current
    )
  }

  const selected =
    list.kind === "ready"
      ? list.collections.find((collection) => collection.id === selectedId)
      : undefined
  const archivedHere = archived !== null && archived.id === selectedId
  // On a phone the open collection is a page of its own, so the list steps aside.
  const open = selected !== undefined || archivedHere

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-2">
        <Link
          href="/documents"
          aria-label="Back"
          className={cn(
            "inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground",
            open && "max-md:hidden"
          )}
        >
          <ArrowLeft aria-hidden className="size-5" />
        </Link>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          Collections
        </h1>
      </div>

      <div className="grid gap-6 md:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className={cn("flex flex-col gap-4", open && "max-md:hidden")}>
          {list.kind === "loading" ? (
            <div
              role="status"
              aria-label="Loading collections"
              aria-busy="true"
              className="flex flex-col gap-2"
            >
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : null}
          {list.kind === "failed" ? (
            <Alert role="none" variant="destructive">
              <XCircle aria-hidden />
              <AlertDescription role="alert" className="text-destructive">
                <b className="font-medium">{LOAD_FAILED}</b>
              </AlertDescription>
              <AlertAction>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setList({ kind: "loading" })
                    setAttempt((count) => count + 1)
                  }}
                >
                  Retry
                </Button>
              </AlertAction>
            </Alert>
          ) : null}
          {list.kind === "ready" && list.collections.length === 0 ? (
            <Card size="sm" role="status">
              <CardContent className="flex flex-col items-center gap-1 py-5 text-center">
                <b className="font-medium text-foreground">
                  No collections yet
                </b>
                <span className="text-sm text-muted-foreground">
                  Start an Ask thread from Documents to create one.
                </span>
              </CardContent>
            </Card>
          ) : null}
          {list.kind === "ready" && list.collections.length > 0 ? (
            <CollectionRows
              collections={list.collections}
              selectedId={selectedId}
            />
          ) : null}
        </div>

        <div className={cn(!open && "max-md:hidden")}>
          {archivedHere ? (
            <div className="flex flex-col gap-4">
              <Link
                href="/documents/collections"
                className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground md:hidden"
              >
                <ArrowLeft aria-hidden className="size-4" />
                Back to collections
              </Link>
              <Alert role="none">
                <Info aria-hidden />
                <AlertDescription role="status" className="text-foreground">
                  <b className="font-medium">
                    {archived.name} archived. Its threads stay readable.
                  </b>
                </AlertDescription>
              </Alert>
            </div>
          ) : null}
          {selected !== undefined && !archivedHere ? (
            <CollectionDetail
              key={selected.id}
              collection={selected}
              onChanged={replace}
              onArchived={archive}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}
