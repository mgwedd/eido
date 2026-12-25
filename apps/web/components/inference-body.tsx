"use client"

import { ChevronLeft, Plus } from "lucide-react"

import type {
  GateInferenceCapabilities,
  GateInferenceRoutes,
  InferenceVendor,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { ReadProblem } from "@/components/day-section"
import { BucketEditor } from "@/components/inference-bucket-editor"
import { BucketList } from "@/components/inference-bucket-list"
import { VendorKeys, type KeyNotice } from "@/components/inference-vendor-keys"
import { InfoTip } from "@/components/info-tip"
import { LoadingRows, UNREACHABLE } from "@/components/settings-parts"
import { ProblemLine } from "@/components/trace-lines"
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
  /** Another list came in force meanwhile. It is the one the edits are compared with now. */
  | { phase: "stale" }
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
  inForce: GateInferenceRoutes
  /** The same list as this page edits it. */
  saved: readonly DraftBucket[]
  /** The list as edited here, not live until saved. */
  draft: readonly DraftBucket[]
  selected: string | null
  editor: EditorState | null
  sign: SignState
  keys: KeyState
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
}

function Empty({ canAdd, onAdd }: { canAdd: boolean; onAdd: () => void }) {
  return (
    <Card>
      <CardContent className="flex flex-col items-start gap-3">
        <div className="flex items-center gap-1">
          <div role="status">
            <h3 className="font-medium">Everything runs on this Mac</h3>
          </div>
          <InfoTip label="What a route does">
            It sends one or more kinds of work to Apple on-device or a vendor.
            The rest stays with the local model.
          </InfoTip>
        </div>
        <Button
          type="button"
          className="min-h-11"
          disabled={!canAdd}
          onClick={onAdd}
        >
          <Plus aria-hidden />
          Add route
        </Button>
      </CardContent>
    </Card>
  )
}

/** The bar that holds the unsaved list: what changed, Discard, and the way to save. */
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
      className="sticky bottom-0 z-10 flex flex-wrap items-center gap-3 rounded-xl border bg-background p-3"
    >
      <p className="flex-1 text-sm">
        <strong className="font-semibold">
          {count} {count === 1 ? "route" : "routes"} edited.
        </strong>{" "}
        Not live until saved.
        {problem === undefined ? null : (
          <ProblemLine role={undefined}>{problem}</ProblemLine>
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
        Review and save
      </Button>
    </section>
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
            : `There is room for ${capabilities.maxBuckets} routes.`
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
    <div className="@container flex flex-col gap-4">
      {state.sign.phase === "refused" ? (
        <ReadProblem
          text={state.sign.message}
          onRetry={handlers.onSign}
          disabled={problem !== undefined}
        />
      ) : null}
      {state.sign.phase === "stale" ? (
        <ProblemLine>
          {dirty
            ? "The routes changed somewhere else, so nothing was saved. Look at your change again."
            : "The routes changed somewhere else. Your change is in them."}
        </ProblemLine>
      ) : null}
      {state.sign.phase === "saved" && !dirty ? (
        <p role="status" className="rounded-xl border px-3 py-2 text-sm">
          Routes saved. They apply to the next request.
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
              Routes
            </Button>
            {editorCard}
            {state.keys.vendor !== null || state.keys.notice !== null
              ? keyCard
              : null}
          </>
        )
      ) : (
        <div className="grid items-start gap-4 @2xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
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
      return <LoadingRows label="Loading routes…" count={3} />
    case "unreachable":
      return <ReadProblem text={UNREACHABLE} onRetry={handlers.onRetry} />
    case "error":
      return (
        <ReadProblem
          text="The routes could not be read."
          onRetry={handlers.onRetry}
        />
      )
    case "ready":
      return <Ready state={state} mobile={mobile} handlers={handlers} />
  }
}
