"use client"

import * as React from "react"

import type { AccessConfirm } from "@eido/schemas"
import { Alert, AlertDescription, AlertTitle } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { FieldGroup, FieldLegend, FieldSet } from "@eido/ui/components/field"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@eido/ui/components/sheet"
import { useIsMobile } from "@eido/ui/hooks/use-mobile"
import { useKeptFocus } from "@/hooks/use-kept-focus"
import {
  type EditField,
  type EditRefusal,
  buildEditedIntent,
  editableFields,
  hasEdits,
} from "@/lib/queue/edit"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { TAP_EFFECT } from "@/lib/approval/sign"
import { actOf } from "@/lib/queue/acts"
import { QueueEditField } from "@/components/queue-edit-fields"
import { useUnsavedWork } from "@/components/things/context"
import { type ChoiceLoad, loadChoices } from "@/lib/queue/edit-choices"
import { describeKind } from "@/lib/today"

/** Consecutive fields of one group (When: Starts, Ends) share a fieldset. */
function grouped(fields: readonly EditField[]) {
  const sections: { group?: string; fields: EditField[] }[] = []
  for (const field of fields) {
    const last = sections.at(-1)
    if (last && field.group !== undefined && last.group === field.group)
      last.fields.push(field)
    else sections.push({ group: field.group, fields: [field] })
  }
  return sections
}

/** Reads the options of every "choice" field when the form opens; each field has its own load. */
function useChoices(fields: readonly EditField[]) {
  const [loads, setLoads] = React.useState<Record<string, ChoiceLoad>>({})
  React.useEffect(() => {
    const controller = new AbortController()
    for (const field of fields) {
      if (field.type !== "choice") continue
      void loadChoices(field, controller.signal).then((load) => {
        if (!controller.signal.aborted)
          setLoads((current) => ({ ...current, [field.key]: load }))
      })
    }
    return () => controller.abort()
  }, [fields])
  return loads
}

/** The editor's form: fields, what a tap does, the gate's refusal and the buttons. */
export function QueueEditForm({
  intentId,
  payload,
  strength,
  why,
  busy,
  refusal,
  onSubmit,
  onCancel,
}: {
  intentId: string
  payload: string
  strength: AccessConfirm
  /** What the card says over its action: this one signs too, and covers the card. */
  why?: React.ReactNode
  busy: boolean
  refusal: EditRefusal | null
  onSubmit: (values: Record<string, string>) => void
  onCancel: () => void
}) {
  const fields = React.useMemo(() => editableFields(payload), [payload])
  const choices = useChoices(fields)
  const [values, setValues] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((field) => [field.key, field.initial]))
  )
  const changed = hasEdits(payload, values)
  // The verb the card would have for what the form holds now.
  const edited = buildEditedIntent(payload, values)
  const { verb } = actOf(
    String(edited?.["kind"]),
    JSON.stringify(edited) ?? payload
  )
  const form = React.useRef<HTMLFormElement>(null)
  useKeptFocus(form, form)
  useUnsavedWork(changed)
  const locked = refusal?.locked === true
  const renderField = (field: EditField) => (
    <QueueEditField
      key={field.key}
      intentId={intentId}
      field={field}
      values={values}
      disabled={busy || locked}
      choices={choices[field.key]}
      onChange={(value) =>
        setValues((current) => ({ ...current, [field.key]: value }))
      }
    />
  )
  return (
    <form
      ref={form}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onSubmit={(event) => {
        event.preventDefault()
        if (changed && !busy && !locked) onSubmit(values)
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6">
        <FieldGroup className="gap-4">
          {grouped(fields).map((section) =>
            section.group === undefined ? (
              section.fields.map(renderField)
            ) : (
              <FieldSet key={section.group} className="gap-3">
                <FieldLegend variant="label" className="mb-0">
                  {section.group}
                </FieldLegend>
                {section.fields.map(renderField)}
              </FieldSet>
            )
          )}
        </FieldGroup>
        {strength === "tap" ? (
          <p className="text-sm text-muted-foreground">{TAP_EFFECT}</p>
        ) : null}
        {refusal ? (
          <Alert variant="destructive">
            <AlertTitle>{refusal.message}</AlertTitle>
            {refusal.detail ? (
              <AlertDescription>{refusal.detail}</AlertDescription>
            ) : null}
          </Alert>
        ) : null}
        {refusal?.retry ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 self-start"
            disabled={busy}
            onClick={() => onSubmit(values)}
          >
            Retry
          </Button>
        ) : null}
        {busy ? (
          // The button says that it waits for the passkey; this is for a screen reader then.
          <p
            role="status"
            className={strength === "tap" ? "text-sm" : "sr-only"}
          >
            {strength === "tap" ? "Approving…" : "Waiting for your passkey"}
          </p>
        ) : null}
      </div>
      {why === undefined ? null : <div className="px-6 pt-4">{why}</div>}
      <SheetFooter className="flex-row justify-end">
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 flex-1 sm:flex-none"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <ConfirmButton
          type="submit"
          strength={strength}
          action={verb}
          className="min-h-11 flex-[2] sm:flex-none"
          busy={busy}
          disabled={!changed || locked}
        />
      </SheetFooter>
    </form>
  )
}

/**
 * Edit before approving: change the designed fields of a pending intent, then sign the edited
 * intent the gate returns. A bottom sheet on phone, a 420px right-hand panel on desktop.
 */
export function QueueEditSheet({
  open,
  intentId,
  kind,
  payload,
  strength,
  why,
  busy,
  refusal,
  onSubmit,
  onOpenChange,
}: {
  open: boolean
  intentId: string
  kind: string
  payload: string
  /** How the edited request is confirmed. */
  strength: AccessConfirm
  why: React.ReactNode
  busy: boolean
  refusal: EditRefusal | null
  onSubmit: (values: Record<string, string>) => void
  onOpenChange: (open: boolean) => void
}) {
  const mobile = useIsMobile()
  return (
    <Sheet open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <SheetContent
        side={mobile ? "bottom" : "right"}
        showCloseButton={false}
        className="max-h-[90dvh] rounded-t-2xl data-[side=right]:max-h-none data-[side=right]:w-[420px] data-[side=right]:rounded-none data-[side=right]:sm:max-w-[420px]"
      >
        <SheetHeader className="flex-row items-baseline justify-between gap-3">
          <SheetTitle>Edit before approving</SheetTitle>
          <SheetDescription>{describeKind(kind)}</SheetDescription>
        </SheetHeader>
        <QueueEditForm
          intentId={intentId}
          payload={payload}
          strength={strength}
          why={why}
          busy={busy}
          refusal={refusal}
          onSubmit={onSubmit}
          onCancel={() => onOpenChange(false)}
        />
      </SheetContent>
    </Sheet>
  )
}
