"use client"

import { KeyRound, PenLine } from "lucide-react"
import * as React from "react"

import type { GateInferenceCapabilities, InferenceVendor } from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { Field, FieldDescription, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { InfoTip } from "@/components/info-tip"
import {
  KEY_PATTERN,
  VENDOR_LABELS,
  vendorHost,
  type KeyReader,
} from "@/lib/admin/inference"

/** What the key card last did: a line for the owner, and whether it is a failure. */
export type KeyNotice = { role: "status" | "alert"; text: string }

/**
 * The one field a key is typed into. The value lives only in the uncontrolled password input and
 * is read at send time through `read`; it is never in state or props, never shown back, and the
 * field is emptied after every attempt that reached the gate.
 */
function KeyForm({
  vendor,
  busy,
  onSign,
  onCancel,
}: {
  vendor: InferenceVendor
  busy: boolean
  onSign: (read: KeyReader) => Promise<void>
  onCancel: () => void
}) {
  const id = React.useId()
  const input = React.useRef<HTMLInputElement>(null)
  const [invalid, setInvalid] = React.useState(false)
  const read = React.useCallback(() => input.current?.value ?? "", [])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!KEY_PATTERN.test(read().trim())) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    try {
      await onSign(read)
    } finally {
      if (input.current) input.current.value = ""
    }
  }

  return (
    <form
      className="flex flex-col gap-3 rounded-xl border p-3"
      onSubmit={(event) => void submit(event)}
    >
      <Field data-invalid={invalid || undefined}>
        <FieldLabel htmlFor={id}>New {VENDOR_LABELS[vendor]} key</FieldLabel>
        <Input
          ref={input}
          id={id}
          type="password"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          autoFocus
          disabled={busy}
          aria-invalid={invalid || undefined}
        />
        <FieldDescription>
          Never shown again. Cleared once signed.
        </FieldDescription>
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy} className="min-h-11">
          <PenLine aria-hidden />
          {busy ? "Waiting for your passkey…" : "Sign and save key"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          className="min-h-11"
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
      {invalid ? (
        <p role="alert" className="text-sm text-destructive">
          A key is 8–512 printable characters with no spaces.
        </p>
      ) : null}
    </form>
  )
}

/** The vendors the gate can reach, whether a key is sealed for each, and the key ceremony. */
function VendorKeys({
  capabilities,
  open,
  busy,
  notice,
  onOpen,
  onCancel,
  onSign,
  onRemove,
}: {
  capabilities: GateInferenceCapabilities
  /** The vendor whose key form is open, if any. */
  open: InferenceVendor | null
  busy: boolean
  notice: KeyNotice | null
  onOpen: (vendor: InferenceVendor) => void
  onCancel: () => void
  onSign: (vendor: InferenceVendor, read: KeyReader) => Promise<void>
  onRemove: (vendor: InferenceVendor) => void
}) {
  return (
    <Card aria-label="Vendor keys">
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <span className="flex items-center gap-1">
          <h3 className="font-medium">Vendor keys</h3>
          <InfoTip label="Where vendor keys are kept">
            Sealed in the gate&apos;s vault. A key leaves this Mac only for the
            vendor&apos;s own host.
          </InfoTip>
        </span>
        <Badge variant="outline">
          <PenLine aria-hidden />
          Signed
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ul className="flex flex-col gap-3">
          {capabilities.vendors.map((vendor) => {
            const isSet =
              capabilities.keys.find((key) => key.vendor === vendor)?.set ===
              true
            return (
              <li key={vendor} className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-medium">
                      {VENDOR_LABELS[vendor]}
                    </span>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {vendorHost(vendor)}
                    </span>
                  </div>
                  <Badge variant={isSet ? "secondary" : "outline"}>
                    {isSet ? "Key set" : "No key"}
                  </Badge>
                  {isSet ? (
                    <>
                      <Button
                        type="button"
                        className="min-h-11"
                        variant="outline"
                        disabled={busy}
                        aria-label={`Replace ${VENDOR_LABELS[vendor]} key`}
                        onClick={() => onOpen(vendor)}
                      >
                        Replace
                      </Button>
                      <Button
                        type="button"
                        className="min-h-11"
                        variant="outline"
                        disabled={busy}
                        aria-label={`Remove ${VENDOR_LABELS[vendor]} key`}
                        onClick={() => onRemove(vendor)}
                      >
                        Remove
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="button"
                      className="min-h-11"
                      variant="outline"
                      disabled={busy}
                      aria-label={`Set ${VENDOR_LABELS[vendor]} key`}
                      onClick={() => onOpen(vendor)}
                    >
                      <KeyRound aria-hidden />
                      Set key
                    </Button>
                  )}
                </div>
                {open === vendor ? (
                  <KeyForm
                    vendor={vendor}
                    busy={busy}
                    onSign={(read) => onSign(vendor, read)}
                    onCancel={onCancel}
                  />
                ) : null}
              </li>
            )
          })}
        </ul>
        <p
          role="status"
          className={
            notice?.role === "alert"
              ? "hidden"
              : "text-sm text-muted-foreground"
          }
        >
          {notice?.role === "status" ? notice.text : ""}
        </p>
        {notice?.role === "alert" ? (
          <p role="alert" className="text-sm text-destructive">
            {notice.text}
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

export { VendorKeys }
