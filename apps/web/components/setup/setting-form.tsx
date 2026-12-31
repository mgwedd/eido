"use client"

import * as React from "react"

import { Field, FieldError, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { PRESS } from "@/components/setup/marks"
import { ProblemLine } from "@/components/trace-lines"
import {
  readFields,
  refusedField,
  saveSettings,
  typedHint,
  type SettingAction,
} from "@/lib/setup/setup"

type FormState =
  | { status: "idle" }
  | { status: "saving" }
  | { status: "saved" }
  | { status: "refused"; problems: Record<string, string>; message?: string }

/** The settings eido writes itself. A fixed value asks nothing; the button is then the whole form. */
function SettingForm({
  action,
  primary,
  onDone,
}: {
  action: SettingAction
  primary: boolean
  onDone: () => void
}) {
  const id = React.useId()
  const form = React.useRef<HTMLFormElement>(null)
  const [typed, setTyped] = React.useState<Record<string, string>>({})
  const [state, setState] = React.useState<FormState>({ status: "idle" })
  const problems = state.status === "refused" ? state.problems : {}
  const asked = action.settings.filter(({ value }) => value === undefined)
  const busy = state.status === "saving"

  function refuse(found: Record<string, string>) {
    setState({ status: "refused", problems: found })
    const [first] = asked.filter(({ key }) => found[key] !== undefined)
    if (first !== undefined)
      form.current
        ?.querySelector<HTMLInputElement>(`[name="${first.key}"]`)
        ?.focus()
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    const read = readFields(action.settings, typed)
    if (!read.ok) {
      refuse(read.problems)
      return
    }
    setState({ status: "saving" })
    const outcome = await saveSettings(read.set)
    if (outcome.status === "ok") {
      setState({ status: "saved" })
      onDone()
      return
    }
    const found = refusedField(asked, outcome.message)
    if (found === undefined)
      setState({ status: "refused", problems: {}, message: outcome.message })
    else refuse(found)
  }

  const line =
    state.status === "saved"
      ? "Saved. eido is restarting that part."
      : busy
        ? "Saving…"
        : ""
  return (
    <form
      ref={form}
      noValidate
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-4"
    >
      {asked.map((field) => {
        const problem = problems[field.key]
        const input = `${id}-${field.key}`
        return (
          <Field key={field.key} data-invalid={problem !== undefined}>
            <FieldLabel htmlFor={input}>{field.ask ?? action.label}</FieldLabel>
            <Input
              id={input}
              name={field.key}
              value={typed[field.key] ?? ""}
              placeholder={typedHint(field.hint)}
              inputMode={field.hint?.includes("@") ? "email" : undefined}
              maxLength={300}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              // Not disabled: that would take the keyboard away from it.
              readOnly={busy}
              aria-invalid={problem !== undefined}
              aria-describedby={
                problem === undefined ? undefined : `${input}-problem`
              }
              onChange={(event) => {
                const { value } = event.target
                setTyped((before) => ({ ...before, [field.key]: value }))
              }}
              className="h-11"
            />
            {problem === undefined ? null : (
              <FieldError id={`${input}-problem`}>{problem}</FieldError>
            )}
          </Field>
        )
      })}
      <ConfirmButton
        type="submit"
        strength="passkey"
        action={action.label}
        variant={primary ? "default" : "outline"}
        busy={busy}
        focusableWhenDisabled
        className={PRESS}
      />
      <p
        role="status"
        data-region="setting"
        className={
          // While it saves the button says so, and a line would push what is below it away.
          state.status === "saved" ? "text-sm text-muted-foreground" : "sr-only"
        }
      >
        {line}
      </p>
      {state.status === "refused" && state.message !== undefined ? (
        <ProblemLine>{state.message}</ProblemLine>
      ) : null}
    </form>
  )
}

export { SettingForm }
