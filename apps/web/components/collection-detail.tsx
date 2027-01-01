"use client"

import { FileText, X } from "lucide-react"
import * as React from "react"
import { Button } from "@eido/ui/components/button"
import { Input } from "@eido/ui/components/input"
import { AskAbout } from "@/components/ask-about"
import { ReadProblem } from "@/components/day-section"
import { documentName } from "@/components/document-row"
import {
  CardFoot,
  LinkRow,
  ListNote,
  LoadingRows,
  OpenButton,
  RowActions,
  RowLink,
} from "@/components/list-parts"
import { useThingTitle, type ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import {
  archiveCollection,
  documentCount,
  loadMembers,
  removeDocument,
  renameCollection,
  startThread,
  type Collection,
  type Member,
} from "@/lib/collections"
import { formatDocumentDate } from "@/lib/documents"
import { thingHref } from "@/lib/things"
import { documentParams } from "@/lib/viewer-url"

const CARD_ROWS = 5

const UPDATE_FAILED = "Couldn't update the collection. Nothing changed."
const LOAD_FAILED = "Couldn't load this collection."

type Members =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; documents: Member[] }

type Panel =
  | { kind: "none" }
  | { kind: "rename"; value: string; taken: boolean }
  | { kind: "archive" }

type Banner =
  | { kind: "none" }
  | { kind: "removed"; message: string }
  | { kind: "failed"; message: string; retry: () => void }

export interface CollectionDetailProps {
  collection: Collection
  size: ThingSize
  /** The collection after core changed it: a new name or a new count. */
  onChanged: (collection: Collection) => void
  onArchived: (collection: Collection) => void
}

/** One collection: its documents, rename, archive and removing a document from it. */
export function CollectionDetail({
  collection,
  size,
  onChanged,
  onArchived,
}: CollectionDetailProps) {
  const [members, setMembers] = React.useState<Members>({ kind: "loading" })
  const [panel, setPanel] = React.useState<Panel>({ kind: "none" })
  const [banner, setBanner] = React.useState<Banner>({ kind: "none" })
  const [busy, setBusy] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const mounted = React.useRef(true)
  const id = collection.id

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    void loadMembers(id, controller.signal).then((documents) => {
      if (controller.signal.aborted) return
      setMembers((current) =>
        documents !== null
          ? { kind: "ready", documents }
          : current.kind === "ready"
            ? current
            : { kind: "failed" }
      )
    })
    return () => controller.abort()
  }, [id, attempt])

  useRefreshOnReturn(() => setAttempt((count) => count + 1), { paused: busy })
  useThingTitle(collection.name)

  const failed = (retry: () => void) =>
    setBanner({ kind: "failed", message: UPDATE_FAILED, retry })

  const rename = async (value: string) => {
    const name = value.trim()
    if (name === "") return
    if (name === collection.name) {
      setPanel({ kind: "none" })
      return
    }
    setBusy(true)
    setBanner({ kind: "none" })
    const result = await renameCollection(id, name)
    if (!mounted.current) return
    setBusy(false)
    if (result.status === "renamed") {
      setPanel({ kind: "none" })
      onChanged(result.collection)
    } else if (result.status === "name_taken") {
      setPanel({ kind: "rename", value, taken: true })
    } else {
      failed(() => void rename(value))
    }
  }

  const archive = async () => {
    setBusy(true)
    setBanner({ kind: "none" })
    const archived = await archiveCollection(id)
    if (!mounted.current) return
    setBusy(false)
    if (archived) {
      onArchived(collection)
    } else {
      setPanel({ kind: "none" })
      failed(() => void archive())
    }
  }

  const remove = async (member: Member) => {
    setBusy(true)
    setBanner({ kind: "none" })
    const updated = await removeDocument(id, member.sha256)
    if (!mounted.current) return
    setBusy(false)
    if (updated === null) {
      failed(() => void remove(member))
      return
    }
    setMembers((current) =>
      current.kind === "ready"
        ? {
            kind: "ready",
            documents: current.documents.filter(
              (candidate) => candidate.sha256 !== member.sha256
            ),
          }
        : current
    )
    setBanner({
      kind: "removed",
      message: `Removed ${documentName(member)}. It is still in Documents.`,
    })
    onChanged(updated)
  }

  const documents = members.kind === "ready" ? members.documents : []
  const shown = size === "full" ? documents : documents.slice(0, CARD_ROWS)
  const hidden = documents.length - shown.length
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        {documentCount(collection.documentCount)} ·{" "}
        {formatDocumentDate(collection.createdAt)}
      </p>

      {banner.kind === "removed" ? <ListNote>{banner.message}</ListNote> : null}
      {banner.kind === "failed" ? (
        <ReadProblem text={banner.message} onRetry={banner.retry} />
      ) : null}

      {members.kind === "loading" ? (
        <LoadingRows label="Loading the documents…" rows={2} />
      ) : null}
      {members.kind === "failed" ? (
        <ReadProblem
          text={LOAD_FAILED}
          onRetry={() => {
            setMembers({ kind: "loading" })
            setAttempt((count) => count + 1)
          }}
        />
      ) : null}
      {members.kind === "ready" && documents.length === 0 ? (
        <ListNote>No documents in this collection.</ListNote>
      ) : null}
      {shown.length > 0 ? (
        <ThingRows aria-label={`Documents in ${collection.name}`}>
          {shown.map((member) => {
            const name = documentName(member)
            return (
              <LinkRow key={member.sha256}>
                <ThingRow
                  mark={
                    <FileText
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  }
                  title={
                    <RowLink
                      href={thingHref(
                        "document",
                        documentParams(member.sha256)
                      )}
                    >
                      {name}
                    </RowLink>
                  }
                  detail={
                    member.type === null
                      ? member.entity.name
                      : `${member.entity.name} · ${member.type}`
                  }
                >
                  <RowActions>
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={busy}
                      aria-label={`Remove ${name} from ${collection.name}`}
                      onClick={() => void remove(member)}
                      className="size-11"
                    >
                      <X aria-hidden />
                    </Button>
                  </RowActions>
                </ThingRow>
              </LinkRow>
            )
          })}
        </ThingRows>
      ) : null}

      {panel.kind === "none" ? (
        <div className="flex flex-wrap gap-2">
          <AskAbout start={() => startThread(id, collection.name)} />
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setBanner({ kind: "none" })
              setPanel({
                kind: "rename",
                value: collection.name,
                taken: false,
              })
            }}
            className="min-h-11"
          >
            Rename
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setBanner({ kind: "none" })
              setPanel({ kind: "archive" })
            }}
            className="min-h-11"
          >
            Archive
          </Button>
        </div>
      ) : null}

      {panel.kind === "rename" ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void rename(panel.value)
          }}
        >
          <label className="flex min-w-48 flex-1 flex-col gap-1.5">
            <span className="text-sm text-muted-foreground">
              Collection name
            </span>
            <Input
              value={panel.value}
              maxLength={100}
              aria-invalid={panel.taken}
              onChange={(event) =>
                setPanel({
                  kind: "rename",
                  value: event.currentTarget.value,
                  taken: false,
                })
              }
              className="min-h-11"
            />
          </label>
          <Button
            type="submit"
            disabled={busy || panel.value.trim() === ""}
            className="min-h-11"
          >
            Save
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setPanel({ kind: "none" })}
            className="min-h-11"
          >
            Cancel
          </Button>
          {panel.taken ? (
            <ProblemLine className="basis-full">
              A collection named {panel.value.trim()} already exists.
            </ProblemLine>
          ) : null}
        </form>
      ) : null}

      {panel.kind === "archive" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="min-w-48 flex-1 text-sm">
            Archive {collection.name}? Its chats stay readable.
          </p>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => void archive()}
            className="min-h-11"
          >
            Archive
          </Button>
          <Button
            variant="ghost"
            onClick={() => setPanel({ kind: "none" })}
            className="min-h-11"
          >
            Cancel
          </Button>
        </div>
      ) : null}

      {hidden > 0 ? (
        <CardFoot>
          <OpenButton kind="collections" params={{ collection: id }}>
            {hidden} more
          </OpenButton>
        </CardFoot>
      ) : null}
    </div>
  )
}
