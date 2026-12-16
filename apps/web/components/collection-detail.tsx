"use client"

import {
  ArrowLeft,
  FileText,
  Info,
  Pencil,
  Archive,
  X,
  XCircle,
} from "lucide-react"
import Link from "next/link"
import * as React from "react"
import { Alert, AlertAction, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardTitle } from "@eido/ui/components/card"
import { Input } from "@eido/ui/components/input"
import { Skeleton } from "@eido/ui/components/skeleton"
import {
  archiveCollection,
  documentCount,
  loadMembers,
  removeDocument,
  renameCollection,
  type Collection,
  type Member,
} from "@/lib/collections"
import { formatDocumentDate, formatSourceLabel } from "@/lib/documents"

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
  /** The collection after core changed it: a new name or a new count. */
  onChanged: (collection: Collection) => void
  onArchived: (collection: Collection) => void
}

/** What the member row shows for the document: its name, else its source and a short hash. */
function memberName(member: Member): string {
  return (
    member.name ??
    `${formatSourceLabel(member.source)} (${member.sha256.slice(0, 8)})`
  )
}

function Notice({
  icon,
  role,
  tone,
  message,
  action,
}: {
  icon: React.ReactNode
  role: "status" | "alert"
  tone: "info" | "error"
  message: string
  action?: React.ReactNode
}) {
  return (
    <Alert role="none" variant={tone === "error" ? "destructive" : "default"}>
      {icon}
      <AlertDescription
        role={role}
        className={tone === "error" ? "text-destructive" : "text-foreground"}
      >
        <b className="font-medium">{message}</b>
      </AlertDescription>
      {action === undefined ? null : <AlertAction>{action}</AlertAction>}
    </Alert>
  )
}

function MemberRows({
  collection,
  documents,
  busy,
  onRemove,
}: {
  collection: Collection
  documents: Member[]
  busy: boolean
  onRemove: (member: Member) => void
}) {
  return (
    <Card
      size="sm"
      role="region"
      aria-label={`Documents in ${collection.name}`}
    >
      <CardContent className="flex flex-col divide-y divide-border">
        {documents.map((member) => {
          const name = memberName(member)
          return (
            <div
              key={member.sha256}
              className="flex min-h-14 items-center gap-3 py-2"
            >
              <span
                aria-hidden
                className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
              >
                <FileText className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="[overflow-wrap:anywhere] text-foreground">
                  {name}
                </span>
                <span className="text-xs text-muted-foreground">
                  {member.type === null
                    ? member.entity.name
                    : `${member.entity.name} · ${member.type}`}
                </span>
              </span>
              <Button
                variant="ghost"
                size="icon"
                disabled={busy}
                aria-label={`Remove ${name} from ${collection.name}`}
                onClick={() => onRemove(member)}
                className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
              >
                <X aria-hidden />
              </Button>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

/** One collection: its documents, rename, archive and removing a document from it. */
export function CollectionDetail({
  collection,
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
      setMembers(
        documents === null ? { kind: "failed" } : { kind: "ready", documents }
      )
    })
    return () => controller.abort()
  }, [id, attempt])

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
      message: `Removed ${memberName(member)} from ${collection.name}. The document is still in Documents.`,
    })
    onChanged(updated)
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <Link
            href="/documents/collections"
            className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground md:hidden"
          >
            <ArrowLeft aria-hidden className="size-4" />
            Back to collections
          </Link>
          <h2 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere] text-foreground">
            {collection.name}
          </h2>
          <span className="text-xs text-muted-foreground">
            {documentCount(collection.documentCount)} ·{" "}
            {formatDocumentDate(collection.createdAt)}
          </span>
        </div>
        <div className="flex shrink-0 gap-1">
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label="Rename collection"
            onClick={() => {
              setBanner({ kind: "none" })
              setPanel({
                kind: "rename",
                value: collection.name,
                taken: false,
              })
            }}
            className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
          >
            <Pencil aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label="Archive collection"
            onClick={() => {
              setBanner({ kind: "none" })
              setPanel({ kind: "archive" })
            }}
            className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
          >
            <Archive aria-hidden />
          </Button>
        </div>
      </div>

      {banner.kind === "removed" ? (
        <Notice
          icon={<Info aria-hidden />}
          role="status"
          tone="info"
          message={banner.message}
        />
      ) : null}
      {banner.kind === "failed" ? (
        <Notice
          icon={<XCircle aria-hidden />}
          role="alert"
          tone="error"
          message={banner.message}
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={banner.retry}
            >
              Retry
            </Button>
          }
        />
      ) : null}

      {panel.kind === "rename" ? (
        <Card size="sm">
          <CardContent>
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                void rename(panel.value)
              }}
            >
              <CardTitle>
                <h3>Rename collection</h3>
              </CardTitle>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm text-muted-foreground">
                  Collection name
                </span>
                <Input
                  aria-label="Collection name"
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
                  className="min-h-11 md:min-h-9"
                />
              </label>
              {panel.taken ? (
                <Notice
                  icon={<XCircle aria-hidden />}
                  role="alert"
                  tone="error"
                  message={`A collection named ${panel.value.trim()} already exists.`}
                />
              ) : null}
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setPanel({ kind: "none" })}
                  className="min-h-11 md:min-h-9"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={busy || panel.value.trim() === ""}
                  className="min-h-11 md:min-h-9"
                >
                  Save
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {panel.kind === "archive" ? (
        <Card size="sm">
          <CardContent className="flex flex-col gap-3">
            <div role="status" className="flex flex-col gap-1">
              <b className="font-medium text-foreground">
                Archive {collection.name}?
              </b>
              <span className="text-sm text-muted-foreground">
                Its Ask threads stay readable.
              </span>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setPanel({ kind: "none" })}
                className="min-h-11 md:min-h-9"
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void archive()}
                className="min-h-11 md:min-h-9"
              >
                Archive
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {members.kind === "loading" ? (
        <div aria-busy="true" className="flex flex-col gap-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : null}
      {members.kind === "failed" ? (
        <Notice
          icon={<XCircle aria-hidden />}
          role="alert"
          tone="error"
          message={LOAD_FAILED}
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setMembers({ kind: "loading" })
                setAttempt((count) => count + 1)
              }}
            >
              Retry
            </Button>
          }
        />
      ) : null}
      {members.kind === "ready" && members.documents.length === 0 ? (
        <Card size="sm" role="status">
          <CardContent className="py-5 text-center">
            <b className="font-medium text-foreground">
              No documents in this collection
            </b>
          </CardContent>
        </Card>
      ) : null}
      {members.kind === "ready" && members.documents.length > 0 ? (
        <MemberRows
          collection={collection}
          documents={members.documents}
          busy={busy}
          onRemove={(member) => void remove(member)}
        />
      ) : null}
    </div>
  )
}
