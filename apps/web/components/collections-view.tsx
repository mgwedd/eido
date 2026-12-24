"use client"

import * as React from "react"
import { Library } from "lucide-react"
import { CollectionDetail } from "@/components/collection-detail"
import {
  CardFoot,
  LinkRow,
  ListNote,
  LoadFailed,
  LoadingRows,
  OpenButton,
  RowLink,
} from "@/components/list-parts"
import type { ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import {
  documentCount,
  loadCollections,
  type Collection,
} from "@/lib/collections"
import { formatDocumentDate } from "@/lib/documents"
import { thingHref } from "@/lib/things"

const CARD_ROWS = 5

type List =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; collections: readonly Collection[] }

export interface CollectionsViewProps {
  /** The collection to open, when there is one. */
  selectedId?: string
  size?: ThingSize
}

/** The live collections, or the one that was opened. */
export function CollectionsView({
  selectedId,
  size = "full",
}: CollectionsViewProps) {
  const full = size === "full"
  const [list, setList] = React.useState<List>({ kind: "loading" })
  const [archived, setArchived] = React.useState<Collection | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  useRefreshOnReturn(() => setAttempt((count) => count + 1))

  React.useEffect(() => {
    const controller = new AbortController()
    void loadCollections(controller.signal).then((collections) => {
      if (controller.signal.aborted) return
      setList((current) =>
        collections !== null
          ? { kind: "ready", collections }
          : current.kind === "ready"
            ? current
            : { kind: "failed" }
      )
    })
    return () => controller.abort()
  }, [attempt])

  const change = (
    edit: (collections: readonly Collection[]) => readonly Collection[]
  ) =>
    setList((current) =>
      current.kind === "ready"
        ? { kind: "ready", collections: edit(current.collections) }
        : current
    )

  if (list.kind === "loading")
    return <LoadingRows label="Loading collections…" rows={3} />
  if (list.kind === "failed")
    return (
      <LoadFailed
        message="Couldn't load collections."
        onRetry={() => {
          setList({ kind: "loading" })
          setAttempt((count) => count + 1)
        }}
      />
    )

  const { collections } = list
  const all = (
    <CardFoot>
      <OpenButton kind="collections" full={full}>
        All collections
      </OpenButton>
    </CardFoot>
  )
  if (selectedId !== undefined) {
    const selected = collections.find(({ id }) => id === selectedId)
    return (
      <div className="@container flex flex-col gap-2">
        {selected === undefined ? (
          <ListNote>
            {archived === null
              ? "This collection is not here."
              : `${archived.name} archived. Its chats stay readable.`}
          </ListNote>
        ) : (
          <CollectionDetail
            key={selected.id}
            collection={selected}
            size={size}
            onChanged={(changed) =>
              change((current) =>
                current.map((candidate) =>
                  candidate.id === changed.id ? changed : candidate
                )
              )
            }
            onArchived={(gone) => {
              setArchived(gone)
              change((current) => current.filter(({ id }) => id !== gone.id))
            }}
          />
        )}
        {all}
      </div>
    )
  }

  if (collections.length === 0)
    return (
      <>
        <ListNote>
          No collections yet. Upload documents to put them in one.
        </ListNote>
        <CardFoot>
          <OpenButton kind="documents">Upload</OpenButton>
        </CardFoot>
      </>
    )
  const shown = full ? collections : collections.slice(0, CARD_ROWS)
  const hidden = collections.length - shown.length
  return (
    <div className="@container flex flex-col gap-2">
      <ThingRows aria-label="Collections">
        {shown.map((collection) => (
          <LinkRow key={collection.id}>
            <ThingRow
              mark={
                <Library
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground"
                />
              }
              title={
                <RowLink
                  href={thingHref(
                    "collections",
                    { collection: collection.id },
                    { full }
                  )}
                >
                  {collection.name}
                </RowLink>
              }
              detail={`${documentCount(collection.documentCount)} · ${formatDocumentDate(collection.createdAt)}`}
            />
          </LinkRow>
        ))}
      </ThingRows>
      {hidden > 0 ? (
        <CardFoot>
          <OpenButton kind="collections">{hidden} more</OpenButton>
        </CardFoot>
      ) : null}
    </div>
  )
}
