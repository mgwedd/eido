"use client"

import { FileText, Upload, X } from "lucide-react"
import * as React from "react"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Progress } from "@eido/ui/components/progress"
import { cn } from "@eido/ui/lib/utils"
import { DocumentsCollect } from "@/components/documents-collect"
import { InfoTip } from "@/components/info-tip"
import { useReachability } from "@/components/reachability"
import { loadEntityChoice, type EntityChoice } from "@/lib/profile"
import {
  rowDisplay,
  uploadFile,
  type ChipTone,
  type RowPhase,
  type UploadHandle,
} from "@/lib/uploads"

const SUPPORTED_TYPES =
  "Text PDFs, EML, MBOX, TXT, MD, CSV, JSON, YAML, LOG, HTML, DOCX, XLSX and PPTX. Up to 25 MB each."

const CHIP_TONES: Readonly<Record<ChipTone, string>> = {
  neutral: "",
  ok: "bg-status-ok/10 text-status-ok",
  warn: "bg-status-warn/10 text-status-warn",
  error: "bg-status-error/10 text-status-error",
}

type Row = { id: number; file: File; phase: RowPhase }

export interface DocumentsUploadProps {
  /** Called when a file has been stored as a new document, so the list can reload. */
  onUploaded: () => void
  /** Called with a new Ask thread's id once the owner starts one from the uploaded documents. */
  onOpenThread: (conversationId: string) => void
}

function isFileDrag(event: React.DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes("Files")
}

/** The unique documents of a finished batch, or none while any file is still in flight or waiting. */
function settledHashes(rows: readonly Row[]): string[] {
  const hashes = new Set<string>()
  for (const row of rows) {
    if (row.phase.kind !== "settled") return []
    const outcome = row.phase.outcome
    if (outcome.kind === "parsed" || outcome.kind === "duplicate")
      hashes.add(outcome.sha256)
  }
  return Array.from(hashes)
}

function UploadRow({
  row,
  onCancel,
}: {
  row: Row
  onCancel: (id: number) => void
}) {
  const display = rowDisplay(row.phase)
  const uploading = row.phase.kind === "uploading"
  return (
    <div className="flex items-start gap-3 border-b border-border py-3 last:border-b-0">
      <FileText
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-sm text-foreground">
          {row.file.name}
        </span>
        <span role={display.role} className="text-xs text-muted-foreground">
          {display.message}
        </span>
        {row.phase.kind === "uploading" ? (
          <Progress
            value={row.phase.percent}
            aria-label={`Uploading ${row.file.name}`}
          />
        ) : null}
      </div>
      {uploading ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Cancel upload of ${row.file.name}`}
          onClick={() => onCancel(row.id)}
          className="size-11 shrink-0"
        >
          <X aria-hidden />
        </Button>
      ) : (
        <Badge
          variant={display.chip.tone === "neutral" ? "secondary" : "default"}
          className={cn("shrink-0", CHIP_TONES[display.chip.tone])}
        >
          {display.chip.label}
        </Badge>
      )}
    </div>
  )
}

/** The Documents upload card: drop or choose files, one entity for the batch, and each file's state. */
export function DocumentsUpload({
  onUploaded,
  onOpenThread,
}: DocumentsUploadProps) {
  const reachable = useReachability() === "reachable"
  const [choice, setChoice] = React.useState<EntityChoice | null>(null)
  const [entityId, setEntityId] = React.useState<string>("")
  const [rows, setRows] = React.useState<Row[]>([])
  const [dragging, setDragging] = React.useState(false)
  const input = React.useRef<HTMLInputElement>(null)
  const dragDepth = React.useRef(0)
  const nextId = React.useRef(0)
  const handles = React.useRef(new Map<number, UploadHandle>())
  const mounted = React.useRef(true)
  const uploaded = React.useRef(onUploaded)

  React.useEffect(() => {
    uploaded.current = onUploaded
  }, [onUploaded])

  React.useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void loadEntityChoice(controller.signal).then((loaded) => {
      if (loaded !== null && mounted.current) setChoice(loaded)
    })
    const active = handles.current
    return () => {
      mounted.current = false
      controller.abort()
      for (const handle of active.values()) handle.cancel()
    }
  }, [])

  const setPhase = React.useCallback(
    (id: number, phase: RowPhase, only?: RowPhase["kind"]) => {
      setRows((prev) =>
        prev.map((row) =>
          row.id === id && (only === undefined || row.phase.kind === only)
            ? { ...row, phase }
            : row
        )
      )
    },
    []
  )

  const begin = React.useCallback(
    (batch: readonly Row[], entity: string) => {
      for (const row of batch) {
        setPhase(row.id, { kind: "uploading", percent: 0 })
        const handle = uploadFile(row.file, entity === "" ? null : entity, {
          onProgress: (percent) =>
            setPhase(row.id, { kind: "uploading", percent }, "uploading"),
          onSent: () => setPhase(row.id, { kind: "parsing" }, "uploading"),
        })
        handles.current.set(row.id, handle)
        void handle.done.then((outcome) => {
          handles.current.delete(row.id)
          if (!mounted.current) return
          if (outcome.kind === "cancelled") {
            setRows((prev) => prev.filter((other) => other.id !== row.id))
          } else if (outcome.kind === "needs_entity") {
            setPhase(row.id, { kind: "needs_entity" })
          } else {
            setPhase(row.id, { kind: "settled", outcome })
            if (outcome.kind === "parsed") uploaded.current()
          }
        })
      }
    },
    [setPhase]
  )

  // With entities loaded and neither a default nor a choice, core would refuse each file.
  const lacksEntity =
    choice !== null && choice.defaultEntityId === null && entityId === ""

  const addFiles = (files: readonly File[]) => {
    if (!reachable || files.length === 0) return
    const batch: Row[] = files.map((file) => ({
      id: nextId.current++,
      file,
      phase: lacksEntity ? { kind: "needs_entity" } : { kind: "parsing" },
    }))
    // A new batch clears the finished rows; files still in flight or waiting for an entity stay.
    setRows((prev) => [
      ...prev.filter((row) => row.phase.kind !== "settled"),
      ...batch,
    ])
    if (!lacksEntity) begin(batch, entityId)
  }

  const queued = rows.filter((row) => row.phase.kind === "needs_entity")

  const cancel = (id: number) => handles.current.get(id)?.cancel()

  // Once the whole batch has settled, the stored documents (new or already known) can be put to use.
  const batchHashes = settledHashes(rows)

  const defaultName =
    choice?.entities.find((entity) => entity.id === choice.defaultEntityId)
      ?.name ?? null

  return (
    <div className="flex flex-col gap-3">
      <section
        aria-label="Upload documents"
        aria-disabled={!reachable}
        onDragEnter={(event) => {
          if (!reachable || !isFileDrag(event)) return
          event.preventDefault()
          dragDepth.current += 1
          setDragging(true)
        }}
        onDragOver={(event) => {
          if (!reachable || !isFileDrag(event)) return
          event.preventDefault()
        }}
        onDragLeave={(event) => {
          if (!reachable || !isFileDrag(event)) return
          dragDepth.current = Math.max(0, dragDepth.current - 1)
          if (dragDepth.current === 0) setDragging(false)
        }}
        onDrop={(event) => {
          if (!reachable || !isFileDrag(event)) return
          event.preventDefault()
          dragDepth.current = 0
          setDragging(false)
          addFiles(Array.from(event.dataTransfer.files))
        }}
        className={cn(
          "flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-5 text-center",
          dragging && "border-primary bg-primary/5",
          !reachable && "opacity-50"
        )}
      >
        <Upload aria-hidden className="size-5 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">
          {dragging ? "Drop to upload" : "Drop files here"}
        </p>
        <input
          ref={input}
          type="file"
          multiple
          tabIndex={-1}
          aria-label="Files to upload"
          className="sr-only"
          disabled={!reachable}
          onChange={(event) => {
            addFiles(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ""
          }}
        />
        <Button
          type="button"
          disabled={!reachable}
          onClick={() => input.current?.click()}
          className="min-h-11"
        >
          Choose files
        </Button>
        <div className="flex items-center gap-2">
          <label
            htmlFor="upload-entity"
            className="text-xs text-muted-foreground"
          >
            Entity
          </label>
          <NativeSelect
            id="upload-entity"
            aria-label="Entity"
            value={entityId}
            disabled={!reachable}
            onChange={(event) => setEntityId(event.currentTarget.value)}
          >
            <NativeSelectOption value="">
              {defaultName === null
                ? "Choose entity"
                : `Default (${defaultName})`}
            </NativeSelectOption>
            {(choice?.entities ?? []).map((entity) => (
              <NativeSelectOption key={entity.id} value={entity.id}>
                {entity.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <InfoTip label="Supported file types">{SUPPORTED_TYPES}</InfoTip>
        </div>
        {reachable ? null : (
          <p role="alert" className="text-sm text-status-error">
            Upload needs a connection to the Mac.
          </p>
        )}
      </section>

      {queued.length > 0 ? (
        <div className="flex items-center gap-3 rounded-lg border border-status-warn/40 bg-status-warn/10 px-3 py-2.5 text-sm">
          <div role="alert" className="flex min-w-0 flex-1 flex-col">
            <b className="font-medium text-foreground">Choose an entity</b>{" "}
            <span className="text-muted-foreground">
              Pick an entity, then upload these documents again.
            </span>
          </div>
          <Button
            type="button"
            disabled={lacksEntity || !reachable}
            onClick={() => begin(queued, entityId)}
            className="min-h-11"
          >
            Upload
          </Button>
        </div>
      ) : null}

      {rows.length > 0 ? (
        <div className="grid items-start gap-3 lg:grid-cols-2">
          <section
            aria-label="Uploaded files"
            className="rounded-xl border border-border px-4"
          >
            {rows.map((row) => (
              <UploadRow key={row.id} row={row} onCancel={cancel} />
            ))}
          </section>
          {batchHashes.length > 0 ? (
            <DocumentsCollect
              key={batchHashes.join()}
              sha256s={batchHashes}
              onOpenThread={onOpenThread}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
