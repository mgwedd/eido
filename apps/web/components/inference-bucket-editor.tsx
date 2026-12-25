"use client"

import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  KeyRound,
  Plus,
  X,
} from "lucide-react"
import * as React from "react"

import type {
  GateInferenceCapabilities,
  InferenceTaskKind,
  InferenceVendor,
} from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@eido/ui/components/field"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@eido/ui/components/dropdown-menu"
import { Input } from "@eido/ui/components/input"
import { Switch } from "@eido/ui/components/switch"
import { ToggleGroup, ToggleGroupItem } from "@eido/ui/components/toggle-group"
import { InfoTip } from "@/components/info-tip"
import {
  KIND_NAMES,
  TASK_KINDS,
  VENDOR_LABELS,
  bucketProblems,
  fallThroughKinds,
  kindNames,
  localOnlyKinds,
  moveItem,
  newVendorProvider,
  providerFor,
  providerKind,
  removeAt,
  replaceAt,
  sendsProtonMail,
  vendorHost,
  vendorsFor,
  type DraftBucket,
  type DraftProvider,
  type ProviderKind,
} from "@/lib/admin/inference"

const PROVIDER_CHOICES: readonly { kind: ProviderKind; label: string }[] = [
  { kind: "local", label: "Local" },
  { kind: "apple-on-device", label: "Apple on-device" },
  { kind: "vendor", label: "Vendor" },
]

const isProviderKind = (value: string): value is ProviderKind =>
  PROVIDER_CHOICES.some((choice) => choice.kind === value)

/** A label with its help beside it. */
function Labelled({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center gap-1">{children}</div>
}

/** One provider: Local, Apple on-device or a vendor with its model and Headroom switch. */
function ProviderEditor({
  label,
  value,
  kinds,
  capabilities,
  blocked,
  error,
  onChange,
}: {
  label: string
  value: DraftProvider
  /** The bucket's kinds, which decide the vendors offered. */
  kinds: readonly InferenceTaskKind[]
  capabilities: GateInferenceCapabilities
  /** Kinds in the bucket that a vendor may not serve. */
  blocked: readonly InferenceTaskKind[]
  error: string | undefined
  onChange: (next: DraftProvider) => void
}) {
  const id = React.useId()
  const vendors = vendorsFor(kinds, capabilities)
  // The vendor in use stays listed when the kinds change under it, so the menu never lies.
  const offered =
    typeof value === "string" || vendors.includes(value.vendor)
      ? vendors
      : [value.vendor, ...vendors]
  const vendorOffReason =
    capabilities.vendors.length === 0
      ? "No vendor is available."
      : blocked.length > 0
        ? `A vendor cannot serve ${blocked.join(", ")}.`
        : undefined
  return (
    <div className="flex flex-col gap-3">
      <ToggleGroup
        aria-label={label}
        value={[providerKind(value)]}
        onValueChange={(next) => {
          const kind = next[0]
          if (kind === undefined || !isProviderKind(kind)) return
          const provider = providerFor(kind, capabilities, value, kinds)
          if (provider !== undefined) onChange(provider)
        }}
        variant="outline"
        spacing={0}
        className="flex-wrap"
      >
        {PROVIDER_CHOICES.map((choice) => (
          <ToggleGroupItem
            key={choice.kind}
            value={choice.kind}
            disabled={choice.kind === "vendor" && vendorOffReason !== undefined}
            title={choice.kind === "vendor" ? vendorOffReason : undefined}
            className="min-h-11"
          >
            {choice.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {typeof value === "string" ? null : (
        <Card size="sm">
          <CardContent className="flex flex-col gap-3">
            <Field>
              <FieldLabel htmlFor={`${id}-vendor`}>Vendor</FieldLabel>
              <DropdownMenu>
                <DropdownMenuTrigger
                  id={`${id}-vendor`}
                  render={
                    <Button
                      variant="outline"
                      className="min-h-11 w-full justify-between"
                    />
                  }
                >
                  {VENDOR_LABELS[value.vendor]}
                  <ChevronDown aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuRadioGroup
                    value={value.vendor}
                    onValueChange={(next) => {
                      const vendor = capabilities.vendors.find(
                        (known) => known === next
                      )
                      if (vendor !== undefined)
                        onChange({
                          ...value,
                          vendor,
                          headroomProxy:
                            vendor !== "lumo" && value.headroomProxy,
                        })
                    }}
                  >
                    {offered.map((vendor) => (
                      <DropdownMenuRadioItem
                        key={vendor}
                        value={vendor}
                        closeOnClick
                        className="min-h-11"
                      >
                        {VENDOR_LABELS[vendor]}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <FieldDescription className="font-mono">
                {vendorHost(value.vendor)}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-model`}>Model</FieldLabel>
              <Input
                id={`${id}-model`}
                value={value.model}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={error === undefined ? undefined : true}
                onChange={(event) =>
                  onChange({ ...value, model: event.target.value })
                }
              />
            </Field>
            <Field orientation="horizontal">
              <Switch
                id={`${id}-headroom`}
                checked={value.headroomProxy}
                disabled={value.vendor === "lumo" && !value.headroomProxy}
                onCheckedChange={(headroomProxy) =>
                  onChange({ ...value, headroomProxy })
                }
              />
              <div className="flex flex-col gap-0.5">
                <Labelled>
                  <FieldLabel htmlFor={`${id}-headroom`}>
                    Send through Headroom
                  </FieldLabel>
                  <InfoTip label="What Headroom does">
                    It compresses prompts on this Mac before they leave.
                  </InfoTip>
                </Labelled>
                {value.vendor === "lumo" ? (
                  <FieldDescription>
                    Headroom cannot reach Lumo.
                  </FieldDescription>
                ) : null}
              </div>
            </Field>
          </CardContent>
        </Card>
      )}
      {error === undefined ? null : <FieldError>{error}</FieldError>}
    </div>
  )
}

/** The steps tried after the primary provider, and the implicit local model at the end. */
function EscalationChain({
  bucket,
  capabilities,
  blocked,
  error,
  keyMissing,
  onChange,
  onSetKey,
}: {
  bucket: DraftBucket
  capabilities: GateInferenceCapabilities
  blocked: readonly InferenceTaskKind[]
  error: string | undefined
  keyMissing: (vendor: InferenceVendor) => boolean
  onChange: (steps: readonly DraftProvider[]) => void
  onSetKey: (vendor: InferenceVendor) => void
}) {
  const full = bucket.steps.length >= capabilities.maxEscalationSteps
  return (
    <section aria-label="Escalation chain" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <Labelled>
          <h3 className="text-sm font-medium">If it fails, try next</h3>
          <InfoTip label="When the next step runs">
            When a step errors, times out, refuses or gives an empty or invalid
            reply. Never when you cancel.
          </InfoTip>
        </Labelled>
        <span className="text-xs text-muted-foreground">
          0–{capabilities.maxEscalationSteps} steps
        </span>
      </div>
      <ol className="flex flex-col gap-3">
        {bucket.steps.map((step, index) => (
          <li key={index} className="flex flex-col gap-2 rounded-xl border p-3">
            <div className="flex items-center gap-2">
              <Badge variant="outline" className="tabular-nums">
                {index + 1}
              </Badge>
              <span className="flex-1 text-sm font-medium">
                Step {index + 1}
              </span>
              <Button
                type="button"
                size="icon"
                className="size-11"
                variant="ghost"
                aria-label={`Move step ${index + 1} up`}
                disabled={index === 0}
                onClick={() => onChange(moveItem(bucket.steps, index, -1))}
              >
                <ArrowUp aria-hidden />
              </Button>
              <Button
                type="button"
                size="icon"
                className="size-11"
                variant="ghost"
                aria-label={`Move step ${index + 1} down`}
                disabled={index === bucket.steps.length - 1}
                onClick={() => onChange(moveItem(bucket.steps, index, 1))}
              >
                <ArrowDown aria-hidden />
              </Button>
              <Button
                type="button"
                size="icon"
                className="size-11"
                variant="ghost"
                aria-label={`Remove step ${index + 1}`}
                onClick={() => onChange(removeAt(bucket.steps, index))}
              >
                <X aria-hidden />
              </Button>
            </div>
            <ProviderEditor
              label={`Step ${index + 1} provider`}
              value={step}
              kinds={bucket.kinds}
              capabilities={capabilities}
              blocked={blocked}
              error={undefined}
              onChange={(next) =>
                onChange(replaceAt(bucket.steps, index, next))
              }
            />
            {typeof step !== "string" && keyMissing(step.vendor) ? (
              <KeyMissing
                vendor={step.vendor}
                next="the next step"
                onSetKey={onSetKey}
              />
            ) : null}
          </li>
        ))}
      </ol>
      {error === undefined ? null : <FieldError>{error}</FieldError>}
      <Button
        type="button"
        variant="outline"
        className="min-h-11 self-start"
        disabled={full}
        title={
          full
            ? `A bucket takes at most ${capabilities.maxEscalationSteps} steps.`
            : undefined
        }
        onClick={() => {
          const vendor = newVendorProvider(capabilities, bucket.kinds)
          onChange([...bucket.steps, vendor ?? "apple-on-device"])
        }}
      >
        <Plus aria-hidden />
        Add step
      </Button>
      <p className="rounded-xl border border-dashed px-3 py-2 text-sm text-muted-foreground">
        Local model · always last
      </p>
    </section>
  )
}

function KeyMissing({
  vendor,
  next,
  onSetKey,
}: {
  vendor: InferenceVendor
  next: string
  onSetKey: (vendor: InferenceVendor) => void
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/40 px-3 py-2 text-sm text-destructive"
    >
      <span className="flex-1">
        No {VENDOR_LABELS[vendor]} key is set. Requests fall through to {next}{" "}
        until you set one.
      </span>
      <Button
        type="button"
        className="min-h-11"
        variant="outline"
        onClick={() => onSetKey(vendor)}
      >
        <KeyRound aria-hidden />
        Set key
      </Button>
    </div>
  )
}

/** The editor for one bucket. It edits a working copy; Apply to list is what commits it. */
function BucketEditor({
  bucket,
  position,
  total,
  others,
  capabilities,
  keySet,
  showErrors,
  isNew,
  onChange,
  onApply,
  onDiscard,
  onDelete,
  onSetKey,
}: {
  bucket: DraftBucket
  position: number
  total: number
  others: readonly DraftBucket[]
  capabilities: GateInferenceCapabilities
  keySet: (vendor: InferenceVendor) => boolean
  showErrors: boolean
  isNew: boolean
  onChange: (next: DraftBucket) => void
  onApply: () => void
  onDiscard: () => void
  onDelete: (() => void) | undefined
  onSetKey: (vendor: InferenceVendor) => void
}) {
  const id = React.useId()
  const problems = showErrors
    ? bucketProblems(bucket, others, capabilities)
    : {}
  const fallThrough = fallThroughKinds(
    bucket.kinds,
    others.slice(0, position - 1)
  )
  const blocked = localOnlyKinds(bucket.kinds, capabilities)
  const hasVendor =
    typeof bucket.provider !== "string" ||
    bucket.steps.some((step) => typeof step !== "string")
  const eligible = TASK_KINDS.filter((kind) =>
    capabilities.remoteEligibleKinds.includes(kind)
  )
  const protonMail = sendsProtonMail(bucket)
  const primaryMissing =
    typeof bucket.provider !== "string" && !keySet(bucket.provider.vendor)
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <h3 className="font-medium">
          {bucket.name === "" ? "New bucket" : bucket.name}
        </h3>
        <Badge variant="outline" className="tabular-nums">
          Bucket {position} of {total}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <Field data-invalid={problems.name === undefined ? undefined : true}>
          <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
          <Input
            id={`${id}-name`}
            value={bucket.name}
            autoComplete="off"
            aria-invalid={problems.name === undefined ? undefined : true}
            onChange={(event) =>
              onChange({ ...bucket, name: event.target.value })
            }
          />
          {problems.name === undefined ? null : (
            <FieldError>{problems.name}</FieldError>
          )}
        </Field>

        <Field>
          <Labelled>
            <FieldLabel>Kinds of work</FieldLabel>
            <InfoTip label="When a kind is in several buckets">
              The first bucket whose input limit fits the request takes it.
            </InfoTip>
          </Labelled>
          <ToggleGroup
            multiple
            aria-label="Kinds of work"
            value={[...bucket.kinds]}
            onValueChange={(next) =>
              onChange({
                ...bucket,
                kinds: TASK_KINDS.filter((kind) => next.includes(kind)),
              })
            }
            variant="outline"
            className="flex-wrap"
          >
            {TASK_KINDS.map((kind) => {
              const barred =
                hasVendor &&
                !bucket.kinds.includes(kind) &&
                vendorsFor([...bucket.kinds, kind], capabilities).length === 0
              return (
                <ToggleGroupItem
                  key={kind}
                  value={kind}
                  disabled={barred}
                  title={
                    barred
                      ? "Stays on this Mac while a vendor is in the chain."
                      : undefined
                  }
                  className="min-h-11"
                >
                  {KIND_NAMES[kind]}
                </ToggleGroupItem>
              )
            })}
          </ToggleGroup>
          <FieldDescription>
            {eligible.length === 0
              ? "No kind may leave this Mac."
              : `Only these may go to a vendor: ${kindNames(eligible)}.`}
          </FieldDescription>
          {fallThrough.size === 0 ? null : (
            <p className="text-sm text-muted-foreground">
              {[...fallThrough]
                .map(
                  ([kind, names]) =>
                    `${KIND_NAMES[kind]} also sits in ${names.join(", ")}, which comes first.`
                )
                .join(" ")}
            </p>
          )}
          {problems.kinds === undefined ? null : (
            <FieldError>{problems.kinds}</FieldError>
          )}
        </Field>

        <Field>
          <Labelled>
            <FieldLabel htmlFor={`${id}-tokens`}>Max input tokens</FieldLabel>
            <InfoTip label="What the input limit does">
              {bucket.provider === "apple-on-device" &&
              bucket.maxInputTokens.trim() === ""
                ? "A larger request skips to the next bucket. With no limit set, one too long for Apple on-device goes to the next step."
                : "A larger request skips to the next bucket. Leave it empty for no limit."}
            </InfoTip>
          </Labelled>
          <Input
            id={`${id}-tokens`}
            value={bucket.maxInputTokens}
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={
              problems.maxInputTokens === undefined ? undefined : true
            }
            onChange={(event) =>
              onChange({ ...bucket, maxInputTokens: event.target.value })
            }
          />
          {problems.maxInputTokens === undefined ? null : (
            <FieldError>{problems.maxInputTokens}</FieldError>
          )}
        </Field>

        <Field>
          <FieldLabel>Provider</FieldLabel>
          <ProviderEditor
            label="Provider"
            value={bucket.provider}
            kinds={bucket.kinds}
            capabilities={capabilities}
            blocked={blocked}
            error={problems.provider}
            onChange={(provider) => onChange({ ...bucket, provider })}
          />
          {protonMail ? (
            <FieldDescription>
              Sends mail from Proton Mail only, and only threads with someone
              outside Proton on them. Names, addresses, phone numbers, links and
              long numbers are swapped for labels before they leave. Mail that
              uses a health, legal or money word stays on this Mac.
            </FieldDescription>
          ) : null}
          {primaryMissing && typeof bucket.provider !== "string" ? (
            <KeyMissing
              vendor={bucket.provider.vendor}
              next={
                bucket.steps.length > 0 ? "the next step" : "the local model"
              }
              onSetKey={onSetKey}
            />
          ) : null}
        </Field>

        <EscalationChain
          bucket={bucket}
          capabilities={capabilities}
          blocked={blocked}
          error={problems.steps}
          keyMissing={(vendor) => !keySet(vendor)}
          onChange={(steps) => onChange({ ...bucket, steps })}
          onSetKey={onSetKey}
        />

        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          {onDelete === undefined || isNew ? null : (
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              onClick={onDelete}
            >
              Delete bucket
            </Button>
          )}
          <span className="flex-1" />
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={onDiscard}
          >
            Discard
          </Button>
          <Button type="button" className="min-h-11" onClick={onApply}>
            Apply to list
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

export { BucketEditor }
