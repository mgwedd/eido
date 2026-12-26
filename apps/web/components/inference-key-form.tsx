"use client"

import { PenLine } from "lucide-react"
import * as React from "react"

import type { InferenceVendor } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { SECRET_INPUT, SavedAs } from "@/components/secret-input"
import { useUnsavedForm } from "@/components/things/context"
import {
  KEY_PATTERN,
  VENDOR_LABELS,
  type KeyReader,
} from "@/lib/admin/inference"

/**
 * The one field a key is typed into. The value lives only in the uncontrolled password input and
 * is read at send time through `read`; it is never in state or props, never shown back, and the
 * field is emptied after every attempt that reached the gate.
 */
export function KeyForm({
  vendor,
  busy,
  problemId,
  onSign,
  onCancel,
}: {
  vendor: InferenceVendor
  busy: boolean
  /** The line that says why the last key was not saved. */
  problemId: string | undefined
  onSign: (read: KeyReader) => Promise<void>
  onCancel: () => void
}) {
  const id = React.useId()
  const input = React.useRef<HTMLInputElement>(null)
  const [invalid, setInvalid] = React.useState(false)
  const read = React.useCallback(() => input.current?.value ?? "", [])
  const unsaved = useUnsavedForm()

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!KEY_PATTERN.test(read().trim())) {
      setInvalid(true)
      input.current?.focus()
      return
    }
    setInvalid(false)
    try {
      await onSign(read)
    } finally {
      if (input.current) input.current.value = ""
      unsaved.clear()
    }
  }

  const wrong = invalid || problemId !== undefined
  const described = [
    `${id}-hint`,
    ...(invalid ? [`${id}-error`] : []),
    ...(problemId === undefined ? [] : [problemId]),
  ].join(" ")
  return (
    <form
      className="flex flex-col gap-3 rounded-xl border p-3"
      onChange={unsaved.onChange}
      onSubmit={(event) => void submit(event)}
    >
      <Field data-invalid={wrong || undefined}>
        <SavedAs name={`eido ${VENDOR_LABELS[vendor]} key`} />
        <FieldLabel htmlFor={id}>New {VENDOR_LABELS[vendor]} key</FieldLabel>
        <Input
          ref={input}
          id={id}
          {...SECRET_INPUT}
          autoFocus
          // Read-only rather than off while it saves, so the focus stays where it is.
          readOnly={busy}
          aria-invalid={wrong || undefined}
          aria-describedby={described}
        />
        <FieldDescription id={`${id}-hint`}>
          It is not shown again.
        </FieldDescription>
        {invalid ? (
          <FieldError id={`${id}-error`}>
            A key is 8–512 printable characters with no spaces.
          </FieldError>
        ) : null}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          disabled={busy}
          focusableWhenDisabled
          className="min-h-11 aria-disabled:opacity-50"
        >
          <PenLine aria-hidden />
          {busy ? "Waiting for your passkey…" : "Save key"}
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
    </form>
  )
}
