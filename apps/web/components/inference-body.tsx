"use client"

import { ChevronLeft, Plus } from "lucide-react"

import type { GateInferenceCapabilities, InferenceVendor } from "@eido/schemas"
import { Alert, AlertAction, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@eido/ui/components/dialog"
import { Skeleton } from "@eido/ui/components/skeleton"
import { AdminError, AdminUnreachable } from "@/components/admin-shell"
import { BucketEditor } from "@/components/inference-bucket-editor"
import { BucketList } from "@/components/inference-bucket-list"
import { VendorKeys, type KeyNotice } from "@/components/inference-vendor-keys"
import {
  changedRows,
  listProblem,
  summarize,
  type DraftBucket,
  type KeyReader,
} from "@/lib/admin/inference"

export type EditorState = {
  /** The working copy; the list holds the bucket as last applied. */
  bucket: DraftBucket
  /** Never applied: it is not in the list yet. */
  isNew: boolean
  showErrors: boolean
}

export type SignState =
  | { phase: "idle" }
  | { phase: "signing" }
  | { phase: "refused"; message: string }
  | { phase: "saved" }

export type KeyState = {
  /** The vendor whose key form is open. */
  vendor: InferenceVendor | null
  busy: boolean
  notice: KeyNotice | null
}

export type ReadyState = {
  status: "ready"
  capabilities: GateInferenceCapabilities
  /** The list as the gate holds it. */
  saved: readonly DraftBucket[]
  /** The list as edited here, not live until signed. */
  draft: readonly DraftBucket[]
  selected: string | null
  editor: EditorState | null
  sign: SignState
  keys: KeyState
  /** The in-app link the owner clicked while the list is unsigned, if they have not chosen yet. */
  leaving: string | null
}

export type InferenceState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "error" }
  | ReadyState

export type InferenceHandlers = {
  onRetry: () => void
  onAdd: () => void
  onSelect: (key: string) => void
  onMove: (key: string, delta: -1 | 1) => void
  onBack: () => void
  onEditorChange: (bucket: DraftBucket) => void
  onApply: () => void
  onDiscard: () => void
  onDelete: () => void
  onDiscardAll: () => void
  onSign: () => void
  onOpenKey: (vendor: InferenceVendor) => void
  onCancelKey: () => void
  onSignKey: (vendor: InferenceVendor, read: KeyReader) => Promise<void>
  onRemoveKey: (vendor: InferenceVendor) => void
  onStay: () => void
  onLeave: () => void
}

function Loading() {
  return (
    <div
      role="status"
      aria-label="Loading routing"
      className="flex flex-col gap-3"
    >
      <Skeleton className="h-6 w-48" />
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-32 w-full" />
    </div>
  )
}

function Empty({
  canAdd,
  onAdd,
}: {
  canAdd: boolean
  onAdd: () => void
}) {
  return (
    <Card>
      <CardContent className="flex flex-col items-start gap-3">
        <div role="status" className="flex flex-col gap-1">
          <h2 className="text-base font-semibold">Everything runs on this Mac</h2>
          <p className="text-sm text-muted-foreground">
            No buckets are set, so every request uses the local model. Add a
            bucket to route a task kind to Apple on-device or a vendor.
          </p>
        </div>
        <Button type="button" disabled={!canAdd} onClick={onAdd}>
          <Plus aria-hidden />
          Add bucket
        </Button>
      </CardContent>
    </Card>
  )
}

/** The bar that holds the unsigned list: what changed, Discard, and the way to sign. */
function SignBar({
  state,
  problem,
  onDiscardAll,
  onSign,
}: {
  state: ReadyState
  problem: string | undefined
  onDiscardAll: () => void
  onSign: () => void
}) {
  const count = changedRows(summarize(state.saved, state.draft)).length
  const signing = state.sign.phase === "signing"
  return (
    <section
      aria-label="Unsaved changes"
      className="sticky bottom-0 z-10 flex flex-wrap items-center gap-3 rounded-xl border bg-background p-3 max-md:bottom-[calc(53px+env(safe-area-inset-bottom))]"
    >
      <p className="flex-1 text-sm">
        <strong className="font-semibold">
          {count} {count === 1 ? "bucket" : "buckets"} edited.
        </strong>{" "}
        Not live until signed.
        {problem === undefined ? null : (
          <span className="block text-destructive">{problem}</span>
        )}
      </p>
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        disabled={signing}
        onClick={onDiscardAll}
      >
        Discard
      </Button>
      <Button
        type="button"
        className="min-h-11"
        disabled={signing || problem !== undefined}
        aria-busy={signing || undefined}
        onClick={onSign}
      >
        {signing ? "Waiting for your passkey…" : "Review and sign"}
      </Button>
    </section>
  )
}

function LeavePrompt({
  open,
  onStay,
  onLeave,
}: {
  open: boolean
  onStay: () => void
  onLeave: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onStay())}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Leave without signing?</DialogTitle>
          <DialogDescription>
            The edited list is not live and is lost if you leave.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onStay}>
            Stay
          </Button>
          <Button type="button" variant="destructive" onClick={onLeave}>
            Leave
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Ready({
  state,
  mobile,
  handlers,
}: {
  state: ReadyState
  mobile: boolean
  handlers: InferenceHandlers
}) {
  const { capabilities, draft, editor } = state
  const keySet = (vendor: InferenceVendor) =>
    capabilities.keys.some((key) => key.vendor === vendor && key.set)
  const canAdd = draft.length < capabilities.maxBuckets
  const dirty = changedRows(summarize(state.saved, state.draft)).length > 0
  const problem = listProblem(draft, capabilities)
  const editing =
    editor === null
      ? null
      : {
          position: editor.isNew
            ? draft.length + 1
            : draft.findIndex((bucket) => bucket.key === editor.bucket.key) + 1,
          total: editor.isNew ? draft.length + 1 : draft.length,
          others: draft.filter((bucket) => bucket.key !== editor.bucket.key),
        }

  const keyCard = (
    <VendorKeys
      capabilities={capabilities}
      open={state.keys.vendor}
      busy={state.keys.busy}
      notice={state.keys.notice}
      onOpen={handlers.onOpenKey}
      onCancel={handlers.onCancelKey}
      onSign={handlers.onSignKey}
      onRemove={handlers.onRemoveKey}
    />
  )
  const list =
    draft.length === 0 ? (
      <Empty canAdd={canAdd} onAdd={handlers.onAdd} />
    ) : (
      <BucketList
        buckets={draft}
        selected={state.selected}
        canAdd={canAdd}
        addReason={
          canAdd
            ? undefined
            : `A list holds at most ${capabilities.maxBuckets} buckets.`
        }
        keySet={keySet}
        onSelect={handlers.onSelect}
        onMove={handlers.onMove}
        onAdd={handlers.onAdd}
      />
    )
  const editorCard =
    editor === null || editing === null ? null : (
      <BucketEditor
        bucket={editor.bucket}
        position={editing.position}
        total={editing.total}
        others={editing.others}
        capabilities={capabilities}
        keySet={keySet}
        showErrors={editor.showErrors}
        isNew={editor.isNew}
        onChange={handlers.onEditorChange}
        onApply={handlers.onApply}
        onDiscard={handlers.onDiscard}
        onDelete={editor.isNew ? undefined : handlers.onDelete}
        onSetKey={handlers.onOpenKey}
      />
    )

  return (
    <div className="flex flex-col gap-4">
      {state.sign.phase === "refused" ? (
        <Alert role="none" variant="destructive">
          <AlertDescription role="alert">{state.sign.message}</AlertDescription>
          <AlertAction>
            <Button
              size="sm"
              variant="outline"
              onClick={handlers.onSign}
              disabled={problem !== undefined}
            >
              Try again
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {state.sign.phase === "saved" && !dirty ? (
        <p
          role="status"
          className="rounded-xl border px-3 py-2 text-sm"
        >
          Routing saved and signed. It applies to the next request.
        </p>
      ) : null}
      {mobile ? (
        editorCard === null ? (
          <>
            {list}
            {keyCard}
          </>
        ) : (
          <>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 self-start"
              onClick={handlers.onBack}
            >
              <ChevronLeft aria-hidden />
              Buckets
            </Button>
            {editorCard}
            {state.keys.vendor !== null || state.keys.notice !== null
              ? keyCard
              : null}
          </>
        )
      ) : (
        <div className="grid items-start gap-4 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
          {list}
          <div className="flex flex-col gap-4">
            {editorCard}
            {keyCard}
          </div>
        </div>
      )}
      {dirty ? (
        <SignBar
          state={state}
          problem={problem}
          onDiscardAll={handlers.onDiscardAll}
          onSign={handlers.onSign}
        />
      ) : null}
      <LeavePrompt
        open={state.leaving !== null}
        onStay={handlers.onStay}
        onLeave={handlers.onLeave}
      />
    </div>
  )
}

/** Everything the page shows, from its state alone; the view feeds it and handles the events. */
export function InferenceBody({
  state,
  mobile,
  handlers,
}: {
  state: InferenceState
  mobile: boolean
  handlers: InferenceHandlers
}) {
  switch (state.status) {
    case "loading":
      return <Loading />
    case "unreachable":
      return <AdminUnreachable onRetry={handlers.onRetry} />
    case "error":
      return (
        <AdminError
          message="Could not read the routing list from the gate."
          onRetry={handlers.onRetry}
        />
      )
    case "ready":
      return <Ready state={state} mobile={mobile} handlers={handlers} />
  }
}
