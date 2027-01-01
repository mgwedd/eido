"use client"

import * as React from "react"
import type { MailSortChange } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { FieldError } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { Label } from "@eido/ui/components/label"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { useUnsavedWork } from "@/components/things/context"
import {
  nameProblem,
  tidy,
  withFolder,
  withLabel,
  withPlace,
} from "@/lib/inbox/change"
import { quoted } from "@/lib/inbox/words"

export const SELECT =
  "min-w-0 max-w-full [&_select]:h-11 [&_select]:text-base md:[&_select]:text-sm"

/** One name to type. Enter saves it, Escape leaves it. */
export function NameForm({
  label,
  initial = "",
  problem,
  onSave,
  onCancel,
}: {
  label: string
  initial?: string
  /** Why a name cannot be used; undefined when it can. */
  problem: (name: string) => string | undefined
  onSave: (name: string) => void
  onCancel: () => void
}) {
  const id = React.useId()
  const [name, setName] = React.useState(initial)
  const [why, setWhy] = React.useState<string>()
  useUnsavedWork(name.trim() !== initial)
  return (
    <form
      className="flex w-full flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        const reason = problem(name)
        setWhy(reason)
        if (reason === undefined) onSave(name.trim())
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return
        event.stopPropagation()
        onCancel()
      }}
    >
      <Label htmlFor={id} className="sr-only">
        {label}
      </Label>
      <Input
        id={id}
        autoFocus
        className="h-11 min-w-32 flex-1"
        placeholder={label}
        value={name}
        aria-invalid={why !== undefined}
        aria-describedby={why === undefined ? undefined : `${id}-why`}
        onChange={(event) => setName(event.target.value)}
      />
      <Button type="submit" className="min-h-11">
        Save
      </Button>
      <Button
        type="button"
        variant="ghost"
        className="min-h-11"
        onClick={onCancel}
      >
        Cancel
      </Button>
      {why === undefined ? null : (
        <FieldError id={`${id}-why`} className="w-full">
          {why}
        </FieldError>
      )}
    </form>
  )
}

/** `current` first when the account has no label by that name yet. */
const names = (labels: readonly string[], current: string | undefined) =>
  current === undefined || labels.includes(current)
    ? labels
    : [current, ...labels]

/** What happens to the group's mail, as a sentence with blanks: where it goes, its label, read. */
export function ChangeSentence({
  name,
  change,
  labels,
  disabled,
  onChange,
}: {
  /** The group's name, so each blank can be told apart when read aloud. */
  name: string
  change: MailSortChange
  labels: readonly string[]
  disabled: boolean
  onChange: (change: MailSortChange) => void
}) {
  const [naming, setNaming] = React.useState<"folder" | "label">()
  const blank = React.useRef<HTMLDivElement>(null)

  const leave = (next?: MailSortChange) => {
    // The form goes away under the focus: give it back to the blank it came from.
    blank.current
      ?.querySelector<HTMLSelectElement>(`select[data-blank="${naming}"]`)
      ?.focus()
    setNaming(undefined)
    if (next !== undefined) onChange(next)
  }

  return (
    <div ref={blank} className="flex flex-wrap items-center gap-2">
      <NativeSelect
        className={SELECT}
        aria-label={`Where ${quoted(name)} goes`}
        data-blank="folder"
        disabled={disabled}
        value={
          change.to === "folder" ? `folder:${change.folder ?? ""}` : change.to
        }
        onChange={({ target: { value } }) => {
          if (value === "new") return setNaming("folder")
          setNaming(undefined)
          onChange(
            value === "archive" || value === "stay"
              ? withPlace(change, value)
              : withFolder(change, value.slice("folder:".length))
          )
        }}
      >
        <NativeSelectOption value="archive">Archive</NativeSelectOption>
        <NativeSelectOption value="stay">Keep in inbox</NativeSelectOption>
        {names(labels, change.folder).map((label) => (
          <NativeSelectOption key={label} value={`folder:${label}`}>
            Move to {quoted(label)}
          </NativeSelectOption>
        ))}
        <NativeSelectOption value="new">New folder…</NativeSelectOption>
      </NativeSelect>
      <NativeSelect
        className={SELECT}
        aria-label={`Label for ${quoted(name)}`}
        data-blank="label"
        disabled={disabled}
        value={change.label === undefined ? "none" : `label:${change.label}`}
        onChange={({ target: { value } }) => {
          if (value === "new") return setNaming("label")
          setNaming(undefined)
          onChange(
            withLabel(
              change,
              value === "none" ? undefined : value.slice("label:".length)
            )
          )
        }}
      >
        <NativeSelectOption value="none">No label</NativeSelectOption>
        {names(labels, change.label).map((label) => (
          <NativeSelectOption key={label} value={`label:${label}`}>
            Label {quoted(label)}
          </NativeSelectOption>
        ))}
        <NativeSelectOption value="new">New label…</NativeSelectOption>
      </NativeSelect>
      <Label className="min-h-11 gap-2.5 px-1 font-normal">
        <Checkbox
          disabled={disabled}
          checked={change.read}
          onCheckedChange={(read) => onChange(tidy({ ...change, read }))}
        />
        Mark read
      </Label>
      {naming === undefined ? null : (
        <NameForm
          key={naming}
          label={naming === "folder" ? "New folder" : "New label"}
          problem={nameProblem}
          onCancel={() => leave()}
          onSave={(text) =>
            leave(
              naming === "folder"
                ? withFolder(change, text)
                : withLabel(change, text)
            )
          }
        />
      )}
    </div>
  )
}
