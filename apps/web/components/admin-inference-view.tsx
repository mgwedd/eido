"use client"

import * as React from "react"

import type { InferenceVendor } from "@eido/schemas"
import { useIsMobile } from "@eido/ui/hooks/use-mobile"
import { useAdmin } from "@/components/admin-step-up"
import {
  InferenceBody,
  type InferenceHandlers,
  type InferenceState,
  type ReadyState,
} from "@/components/inference-body"
import type { KeyNotice } from "@/components/inference-vendor-keys"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import {
  STATUS_LABELS,
  VENDOR_LABELS,
  bucketProblems,
  removeKey,
  changedRows,
  fromRoutes,
  hasProblems,
  loadCapabilities,
  loadInference,
  moveItem,
  newBucket,
  notSaved,
  saveRoutes,
  setKey,
  summarize,
  toRoutes,
  type DraftBucket,
  type KeyReader,
  type SaveResult,
} from "@/lib/admin/inference"
import { heldRoutesDraft, holdRoutesDraft } from "@/lib/admin/routes-draft"

const IDLE_KEYS = { vendor: null, busy: false, notice: null } as const

const edit = (bucket: DraftBucket) => ({
  bucket,
  isNew: false,
  showErrors: false,
})

/** What a key change came to, as the line the key card shows. */
function keyNotice(
  vendor: InferenceVendor,
  action: "set" | "remove",
  result: SaveResult
): KeyNotice | null {
  const name = VENDOR_LABELS[vendor]
  switch (result.kind) {
    case "saved":
      return {
        role: "status",
        text: `${name} key ${action === "set" ? "saved" : "removed"}.`,
      }
    case "cancelled":
      return { role: "status", text: "Cancelled. Nothing was saved." }
    case "expired":
      return null
    case "refused":
      return {
        role: "alert",
        text: `Key not ${action === "set" ? "saved" : "removed"}: ${result.reason.replace(/\.$/, "")}.${
          action === "set" ? " The field is cleared; type it again." : ""
        }`,
      }
  }
}

function AdminInferenceView() {
  const admin = useAdmin()
  const mobile = useIsMobile()
  const [state, setState] = React.useState<InferenceState>({
    status: "loading",
  })
  const mounted = React.useRef(true)
  const mobileRef = React.useRef(mobile)
  const sessionEnded = React.useRef(admin.sessionEnded)
  const confirms = React.useRef(admin)
  const latest = React.useRef(state)
  React.useEffect(() => {
    mobileRef.current = mobile
    sessionEnded.current = admin.sessionEnded
    confirms.current = admin
    latest.current = state
  })

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** Changes the page's state only once it has loaded. */
  const update = React.useCallback(
    (change: (ready: ReadyState) => ReadyState) =>
      setState((current) =>
        current.status === "ready" ? change(current) : current
      ),
    []
  )

  /** Reads the list and the capabilities; null when the session has ended. */
  const read = React.useCallback(
    async (signal?: AbortSignal): Promise<InferenceState | null> => {
      const outcome = await loadInference(signal)
      if (outcome.kind === "expired") return null
      if (outcome.kind !== "ok")
        return {
          status: outcome.kind === "unreachable" ? "unreachable" : "error",
        }
      const saved = fromRoutes(outcome.value.routes)
      const draft = heldRoutesDraft(toRoutes(saved)) ?? saved
      const first = draft[0]
      const open = mobileRef.current || first === undefined ? null : first
      return {
        status: "ready",
        capabilities: outcome.value.capabilities,
        inForce: outcome.value.routes,
        saved,
        draft,
        selected: open?.key ?? null,
        editor: open === null ? null : edit(open),
        sign: { phase: "idle" },
        keys: IDLE_KEYS,
      }
    },
    []
  )

  const show = React.useCallback((next: InferenceState | null) => {
    if (!mounted.current) return
    if (next === null) sessionEnded.current()
    else setState(next)
  }, [])

  const load = React.useCallback(() => {
    setState({ status: "loading" })
    void read().then(show)
  }, [read, show])

  React.useEffect(() => {
    const controller = new AbortController()
    void read(controller.signal).then((next) => {
      if (!controller.signal.aborted) show(next)
    })
    return () => controller.abort()
  }, [read, show])

  useRetryOnReturn(
    state.status === "unreachable" || state.status === "error",
    load
  )

  // What is on screen here is newer than a read: it holds the edits.
  const tellOthers = useSettingsChanged(() => undefined)

  const dirty =
    state.status === "ready" &&
    changedRows(summarize(state.saved, state.draft)).length > 0

  // Edits not saved yet outlive this card, which can close or change size at any moment.
  const saved = state.status === "ready" ? state.saved : null
  const draft = state.status === "ready" ? state.draft : null
  React.useEffect(() => {
    if (saved !== null) holdRoutesDraft(toRoutes(saved), dirty ? draft : null)
  }, [saved, draft, dirty])
  React.useEffect(() => {
    if (saved !== null) tellOthers()
  }, [saved, dirty, tellOthers])

  const reloadCapabilities = React.useCallback(async () => {
    const outcome = await loadCapabilities()
    if (!mounted.current) return false
    if (outcome.kind !== "ok") return false
    update((ready) => ({ ...ready, capabilities: outcome.value }))
    return true
  }, [update])

  const handlers = React.useMemo<InferenceHandlers>(() => {
    const clean = (ready: ReadyState): ReadyState => ({
      ...ready,
      sign: ready.sign.phase === "signing" ? ready.sign : { phase: "idle" },
    })
    /** After the editor's bucket is gone or finished: the next card on desktop, none on phone. */
    const reselect = (
      ready: ReadyState,
      draft: readonly DraftBucket[],
      at: number
    ): ReadyState => {
      const next = mobileRef.current
        ? undefined
        : (draft[at] ?? draft[draft.length - 1])
      return {
        ...ready,
        draft,
        selected: next?.key ?? null,
        editor: next === undefined ? null : edit(next),
      }
    }

    const runKey = async (
      vendor: InferenceVendor,
      /** The new key; absent to remove the one there is. */
      read?: KeyReader
    ) => {
      update((ready) => ({
        ...ready,
        keys: { ...ready.keys, busy: true, notice: null },
      }))
      const { signed, tapped } = confirms.current
      const result = await (read === undefined
        ? removeKey(tapped, vendor)
        : setKey(signed, vendor, read))
      if (!mounted.current) return
      if (result.kind === "expired") sessionEnded.current()
      if (result.kind === "saved") tellOthers()
      const refreshed =
        result.kind === "saved" ? await reloadCapabilities() : true
      if (!mounted.current) return
      const notice = keyNotice(
        vendor,
        read === undefined ? "remove" : "set",
        result
      )
      update((ready) => ({
        ...ready,
        keys: {
          vendor: result.kind === "saved" ? null : ready.keys.vendor,
          busy: false,
          notice:
            notice !== null && !refreshed
              ? {
                  role: "status",
                  text: `${notice.text} Open this again to see its state.`,
                }
              : notice,
        },
      }))
    }

    return {
      onRetry: load,
      onAdd: () =>
        update((ready) => ({
          ...ready,
          selected: null,
          editor: { bucket: newBucket(), isNew: true, showErrors: false },
        })),
      onSelect: (key) =>
        update((ready) => {
          const bucket = ready.draft.find((item) => item.key === key)
          return bucket === undefined
            ? ready
            : { ...ready, selected: key, editor: edit(bucket) }
        }),
      onMove: (key, delta) =>
        update((ready) =>
          clean({
            ...ready,
            draft: moveItem(
              ready.draft,
              ready.draft.findIndex((item) => item.key === key),
              delta
            ),
          })
        ),
      onBack: () => update((ready) => ({ ...ready, editor: null })),
      onEditorChange: (bucket) =>
        update((ready) =>
          ready.editor === null
            ? ready
            : { ...ready, editor: { ...ready.editor, bucket } }
        ),
      onApply: () =>
        update((ready) => {
          const { editor } = ready
          if (editor === null) return ready
          const others = ready.draft.filter(
            (item) => item.key !== editor.bucket.key
          )
          if (
            hasProblems(
              bucketProblems(editor.bucket, others, ready.capabilities)
            )
          )
            return { ...ready, editor: { ...editor, showErrors: true } }
          const draft = editor.isNew
            ? [...ready.draft, editor.bucket]
            : ready.draft.map((item) =>
                item.key === editor.bucket.key ? editor.bucket : item
              )
          return clean({
            ...ready,
            draft,
            selected: editor.bucket.key,
            editor: mobileRef.current ? null : edit(editor.bucket),
          })
        }),
      onDiscard: () =>
        update((ready) => {
          const { editor } = ready
          if (editor === null) return ready
          if (editor.isNew) return reselect(ready, ready.draft, 0)
          const applied = ready.draft.find(
            (item) => item.key === editor.bucket.key
          )
          return mobileRef.current || applied === undefined
            ? { ...ready, editor: null }
            : { ...ready, editor: edit(applied) }
        }),
      onDelete: () =>
        update((ready) => {
          const { editor } = ready
          if (editor === null) return ready
          const at = ready.draft.findIndex(
            (item) => item.key === editor.bucket.key
          )
          return clean(
            reselect(
              ready,
              ready.draft.filter((item) => item.key !== editor.bucket.key),
              at
            )
          )
        }),
      onDiscardAll: () =>
        update((ready) => {
          const editing = ready.editor
          const kept =
            editing === null || editing.isNew
              ? undefined
              : ready.saved.find((item) => item.key === editing.bucket.key)
          const first = mobileRef.current ? undefined : ready.saved[0]
          const next = kept !== undefined && !mobileRef.current ? kept : first
          return clean({
            ...ready,
            draft: ready.saved,
            selected: next?.key ?? null,
            editor: next === undefined ? null : edit(next),
          })
        }),
      onSign: () => {
        void (async () => {
          const ready = latest.current
          if (ready.status !== "ready" || ready.sign.phase === "signing") return
          update((item) => ({ ...item, sign: { phase: "signing" } }))
          const fields = [
            ...changedRows(summarize(ready.saved, ready.draft)).map(
              (row) =>
                [
                  row.status === "removed" ? `${row.name} (removed)` : row.name,
                  row.detail === ""
                    ? STATUS_LABELS[row.status]
                    : `${STATUS_LABELS[row.status]}: ${row.detail}`,
                ] as const
            ),
            ["Routes after", String(ready.draft.length)] as const,
          ]
          const result = await saveRoutes(
            confirms.current,
            ready.inForce,
            ready.draft,
            fields
          )
          if (!mounted.current) return
          if (result.kind === "stale") {
            const now = await loadInference()
            if (!mounted.current) return
            if (now.kind === "expired") sessionEnded.current()
            // The edits stay, over the list that is in force now.
            update((item) => ({
              ...item,
              ...(now.kind === "ok"
                ? {
                    inForce: now.value.routes,
                    saved: fromRoutes(now.value.routes),
                    sign: { phase: "stale" },
                  }
                : {
                    sign: {
                      phase: "refused",
                      message: notSaved("the routes changed somewhere else"),
                    },
                  }),
            }))
            return
          }
          if (result.kind === "expired") sessionEnded.current()
          update((item) => ({
            ...item,
            ...(result.kind === "saved"
              ? { inForce: toRoutes(ready.draft), saved: ready.draft }
              : {}),
            sign:
              result.kind === "saved"
                ? { phase: "saved" }
                : result.kind === "refused"
                  ? { phase: "refused", message: notSaved(result.reason) }
                  : { phase: "idle" },
          }))
        })()
      },
      onOpenKey: (vendor) =>
        update((ready) => ({
          ...ready,
          keys: { vendor, busy: false, notice: null },
        })),
      onCancelKey: () => update((ready) => ({ ...ready, keys: IDLE_KEYS })),
      onSignKey: (vendor, read) => runKey(vendor, read),
      onRemoveKey: (vendor) => void runKey(vendor),
    }
  }, [load, reloadCapabilities, tellOthers, update])

  return <InferenceBody state={state} mobile={mobile} handlers={handlers} />
}

export { AdminInferenceView }
