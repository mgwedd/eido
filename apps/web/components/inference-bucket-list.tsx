"use client"

import { ArrowDown, ArrowUp, Plus, TriangleAlert } from "lucide-react"
import * as React from "react"

import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { InfoTip } from "@/components/info-tip"
import {
  fallThroughKinds,
  keyFlag,
  KIND_NAMES,
  kindNames,
  providerLabel,
  type DraftBucket,
  type DraftProvider,
} from "@/lib/admin/inference"
import type { InferenceTaskKind, InferenceVendor } from "@eido/schemas"

/** The providers a bucket tries in order, ending with the implicit local model. */
function Chain({ bucket }: { bucket: DraftBucket }) {
  const providers: readonly DraftProvider[] = [bucket.provider, ...bucket.steps]
  return (
    <ol
      aria-label="Providers in order"
      className="flex flex-wrap items-center gap-1 text-xs"
    >
      {providers.map((provider, index) => (
        <React.Fragment key={index}>
          {index > 0 ? (
            <li aria-hidden className="text-muted-foreground">
              →
            </li>
          ) : null}
          <li>
            <Badge variant="secondary">{providerLabel(provider)}</Badge>
          </li>
        </React.Fragment>
      ))}
      {providers.length > 0 && providers.at(-1) !== "local" ? (
        <>
          <li aria-hidden className="text-muted-foreground">
            →
          </li>
          <li>
            <Badge variant="outline" className="border-dashed">
              Local model
            </Badge>
          </li>
        </>
      ) : null}
    </ol>
  )
}

function BucketCard({
  bucket,
  index,
  count,
  fallThrough,
  selected,
  keySet,
  onSelect,
  onMove,
}: {
  bucket: DraftBucket
  index: number
  /** Kinds an earlier bucket also holds: this bucket gets them only when that one is skipped. */
  fallThrough: readonly InferenceTaskKind[]
  count: number
  selected: boolean
  keySet: (vendor: InferenceVendor) => boolean
  onSelect: () => void
  onMove: (delta: -1 | 1) => void
}) {
  const flag = keyFlag(bucket, keySet)
  const limit = bucket.maxInputTokens.trim()
  return (
    <li>
      <Card
        data-selected={selected || undefined}
        className={selected ? "ring-2 ring-foreground" : undefined}
      >
        <CardHeader className="flex flex-row items-start gap-3">
          <button
            type="button"
            aria-label={`Bucket ${index + 1}, ${bucket.name}`}
            aria-current={selected || undefined}
            onClick={onSelect}
            onKeyDown={(event) => {
              if (!event.altKey) return
              if (event.key === "ArrowUp" && index > 0) {
                event.preventDefault()
                onMove(-1)
              } else if (event.key === "ArrowDown" && index < count - 1) {
                event.preventDefault()
                onMove(1)
              }
            }}
            className="flex min-h-11 flex-1 flex-col gap-2 rounded-xl text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
          >
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="tabular-nums">
                {index + 1}
              </Badge>
              <span className="text-base font-semibold">{bucket.name}</span>
              <span className="text-xs text-muted-foreground">
                {limit === "" ? "No limit" : `${limit} tokens max`}
              </span>
            </span>
            <span className="flex flex-wrap gap-1">
              {bucket.kinds.map((kind) => (
                <Badge key={kind} variant="outline">
                  {KIND_NAMES[kind]}
                </Badge>
              ))}
            </span>
            {fallThrough.length === 0 ? null : (
              <span className="text-xs text-muted-foreground">
                An earlier bucket also takes {kindNames(fallThrough)}
              </span>
            )}
            <Chain bucket={bucket} />
            {flag === undefined ? null : (
              <span className="flex items-center gap-1.5 text-xs text-destructive">
                <TriangleAlert aria-hidden className="size-3.5" />
                {flag}
              </span>
            )}
          </button>
          <div className="flex shrink-0 flex-col gap-1">
            <Button
              type="button"
              size="icon"
              className="size-11"
              variant="ghost"
              aria-label={`Move ${bucket.name} up`}
              disabled={index === 0}
              onClick={() => onMove(-1)}
            >
              <ArrowUp aria-hidden />
            </Button>
            <Button
              type="button"
              size="icon"
              className="size-11"
              variant="ghost"
              aria-label={`Move ${bucket.name} down`}
              disabled={index === count - 1}
              onClick={() => onMove(1)}
            >
              <ArrowDown aria-hidden />
            </Button>
          </div>
        </CardHeader>
      </Card>
    </li>
  )
}

/** The ordered list: first match wins, and no match means the local model. */
function BucketList({
  buckets,
  selected,
  canAdd,
  addReason,
  keySet,
  onSelect,
  onMove,
  onAdd,
}: {
  buckets: readonly DraftBucket[]
  selected: string | null
  canAdd: boolean
  addReason: string | undefined
  keySet: (vendor: InferenceVendor) => boolean
  onSelect: (key: string) => void
  onMove: (key: string, delta: -1 | 1) => void
  onAdd: () => void
}) {
  return (
    <section aria-label="Buckets" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-1">
          <h3 className="text-sm font-medium text-muted-foreground">Buckets</h3>
          <InfoTip label="Which bucket takes a request">
            The first one that has the kind of work and room for its length.
          </InfoTip>
        </span>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={!canAdd}
          title={addReason}
          onClick={onAdd}
        >
          <Plus aria-hidden />
          Add bucket
        </Button>
      </div>
      <ol className="flex flex-col gap-3">
        {buckets.map((bucket, index) => (
          <BucketCard
            key={bucket.key}
            bucket={bucket}
            index={index}
            count={buckets.length}
            fallThrough={[
              ...fallThroughKinds(bucket.kinds, buckets.slice(0, index)).keys(),
            ]}
            selected={bucket.key === selected}
            keySet={keySet}
            onSelect={() => onSelect(bucket.key)}
            onMove={(delta) => onMove(bucket.key, delta)}
          />
        ))}
      </ol>
      <Card size="sm" className="border-dashed">
        <CardContent className="flex items-center gap-2 text-sm text-muted-foreground">
          <span aria-hidden>∅</span>
          No bucket matches → Local model
        </CardContent>
      </Card>
    </section>
  )
}

export { BucketList }
