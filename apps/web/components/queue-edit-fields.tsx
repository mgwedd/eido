"use client"

import * as React from "react"
import { Plus, X } from "lucide-react"

import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import {
  Field,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Switch } from "@eido/ui/components/switch"
import { Textarea } from "@eido/ui/components/textarea"
import { ToggleGroup, ToggleGroupItem } from "@eido/ui/components/toggle-group"
import { UnseenNote } from "@/components/exact"
import { ProblemLine } from "@/components/trace-lines"
import { ALL_DAY_KEY, type EditField, isChanged } from "@/lib/queue/edit"
import {
  type ChoiceLoad,
  choiceNoun,
  shownOptions,
} from "@/lib/queue/edit-choices"
import { DOMAIN_LABELS } from "@/lib/queue/recipient-domains"

/** A changed field gets a stronger border. */
const CHANGED = "data-[changed=true]:border-foreground"
const SELECT =
  "w-full [&_select]:min-h-11 [&_select]:data-[changed=true]:border-foreground"
/** The same outline around a control made of several parts. */
const CHANGED_BOX =
  "rounded-lg border border-transparent data-[changed=true]:border-foreground"

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

const splitTags = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")

type ControlProps = {
  id: string
  field: EditField
  value: string
  changed: boolean
  disabled: boolean
  /** What a "choice" field lists; absent for every other type. */
  choices?: ChoiceLoad
  onChange: (value: string) => void
}

/**
 * A calendar, reminder list, folder or sending account, picked from what is listed. The current value stays
 * selectable whatever the listing holds; while the options load or when they cannot be read the
 * picker is locked on it, and the other fields stay editable.
 */
function ChoiceControl({
  id,
  field,
  value,
  changed,
  disabled,
  choices,
  onChange,
}: ControlProps) {
  const load: ChoiceLoad = choices ?? { status: "loading" }
  const options = shownOptions(field, load)
  return (
    <div className="flex flex-col gap-2">
      <NativeSelect
        id={id}
        value={value}
        disabled={disabled || load.status !== "ready"}
        data-changed={changed}
        className={SELECT}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <NativeSelectOption key={option.value} value={option.value}>
            {option.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {load.status === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading {choiceNoun(field)} options
        </p>
      ) : null}
      {load.status === "error" ? (
        <ProblemLine>
          Couldn&apos;t load the {choiceNoun(field)} options. The current value
          is kept.
        </ProblemLine>
      ) : null}
      {load.status === "ready" && load.truncated ? (
        <p className="text-sm text-muted-foreground">
          Some folders are not listed.
        </p>
      ) : null}
    </div>
  )
}

/**
 * Things schedules for today, this evening (only where the field offers it), someday or a date:
 * the choices the Things executor acts on.
 */
function WhenControl({
  id,
  field,
  value,
  changed,
  disabled,
  onChange,
}: ControlProps) {
  const [picking, setPicking] = React.useState(false)
  const choice =
    value === "today" || value === "someday"
      ? value
      : value === "evening" && field.evening === true
        ? "evening"
        : DATE_ONLY.test(value) || picking
          ? "date"
          : ""
  return (
    <div className="flex flex-col gap-2">
      <div data-changed={changed} className={`w-fit p-1 ${CHANGED_BOX}`}>
        <ToggleGroup
          aria-labelledby={`${id}-label`}
          variant="outline"
          value={choice === "" ? [] : [choice]}
          disabled={disabled}
          onValueChange={(next) => {
            const [picked] = next
            if (
              picked === "today" ||
              picked === "evening" ||
              picked === "someday"
            ) {
              setPicking(false)
              onChange(picked)
            } else if (picked === "date") setPicking(true)
          }}
        >
          <ToggleGroupItem value="today" className="min-h-11">
            Today
          </ToggleGroupItem>
          {field.evening === true ? (
            <ToggleGroupItem value="evening" className="min-h-11">
              This evening
            </ToggleGroupItem>
          ) : null}
          <ToggleGroupItem value="someday" className="min-h-11">
            Someday
          </ToggleGroupItem>
          <ToggleGroupItem value="date" className="min-h-11">
            Pick a date
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      {choice === "date" ? (
        <Input
          id={id}
          type="date"
          aria-label={`${field.label} date`}
          value={DATE_ONLY.test(value) ? value : ""}
          disabled={disabled}
          data-changed={changed}
          className={`min-h-11 ${CHANGED}`}
          onChange={(event) =>
            onChange(
              event.target.value === "" ? field.initial : event.target.value
            )
          }
        />
      ) : null}
    </div>
  )
}

/** The tags as chips, each removable, with a field to add one. */
function TagsControl({
  id,
  field,
  value,
  changed,
  disabled,
  onChange,
}: ControlProps) {
  const [draft, setDraft] = React.useState("")
  const tags = splitTags(value)
  const add = () => {
    const added = splitTags(draft).filter((tag) => !tags.includes(tag))
    setDraft("")
    if (added.length > 0) onChange([...tags, ...added].join(", "))
  }
  return (
    <div
      data-changed={changed}
      className={`flex flex-col gap-2 p-1 ${CHANGED_BOX}`}
    >
      {tags.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label={field.label}>
          {tags.map((tag) => (
            <li key={tag}>
              <Badge
                variant="secondary"
                className="h-11 gap-1 pr-1 pointer-fine:h-7"
              >
                {tag}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="size-11 pointer-fine:size-6"
                  aria-label={`Remove tag ${tag}`}
                  disabled={disabled}
                  onClick={() =>
                    onChange(tags.filter((item) => item !== tag).join(", "))
                  }
                >
                  <X />
                </Button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        <Input
          id={id}
          value={draft}
          disabled={disabled}
          className="min-h-11"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return
            event.preventDefault()
            add()
          }}
        />
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={disabled || splitTags(draft).length === 0}
          onClick={add}
        >
          Add tag
        </Button>
      </div>
    </div>
  )
}

type ChecklistRow = { key: number; text: string }

function checklistItems(value: string): string[] {
  if (value === "") return []
  const parsed: unknown = JSON.parse(value)
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : []
}

/**
 * The checklist as one field per item, each removable, with a button to add one. Empty rows stay
 * on screen while the owner types but are not submitted; the value is a JSON array of the items
 * with text, or empty when there are none.
 */
function ChecklistControl({
  id,
  value,
  changed,
  disabled,
  onChange,
}: ControlProps) {
  const [{ rows, next }, setState] = React.useState(() => {
    const texts = checklistItems(value)
    return {
      rows: texts.map((text, key): ChecklistRow => ({ key, text })),
      next: texts.length,
    }
  })
  const update = (updated: ChecklistRow[]) => {
    setState({ rows: updated, next })
    const items = updated
      .map((row) => row.text.trim())
      .filter((text) => text !== "")
    onChange(items.length === 0 ? "" : JSON.stringify(items))
  }
  return (
    <div
      data-changed={changed}
      className={`flex flex-col gap-2 p-1 ${CHANGED_BOX}`}
    >
      {rows.length === 0 ? null : (
        <ul className="flex flex-col gap-2">
          {rows.map((row, index) => (
            <li key={row.key} className="flex gap-2">
              <Input
                id={index === 0 ? id : undefined}
                aria-label={`Checklist item ${index + 1}`}
                value={row.text}
                disabled={disabled}
                className="min-h-11"
                onChange={(event) =>
                  update(
                    rows.map((item) =>
                      item.key === row.key
                        ? { ...item, text: event.target.value }
                        : item
                    )
                  )
                }
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="min-h-11 min-w-11"
                aria-label={`Remove item ${index + 1}`}
                disabled={disabled}
                onClick={() =>
                  update(rows.filter((item) => item.key !== row.key))
                }
              >
                <X />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Button
        type="button"
        variant="outline"
        className="min-h-11 self-start"
        disabled={disabled}
        onClick={() =>
          setState({
            rows: [...rows, { key: next, text: "" }],
            next: next + 1,
          })
        }
      >
        <Plus />
        Add item
      </Button>
    </div>
  )
}

function FieldControl(props: ControlProps) {
  const { id, field, value, changed, disabled, onChange } = props
  const shared = { id, value, disabled, "data-changed": changed }
  switch (field.type) {
    case "block":
      return (
        <Textarea
          {...shared}
          rows={5}
          className={`min-h-11 ${CHANGED}`}
          onChange={(event) => onChange(event.target.value)}
        />
      )
    case "choice":
      return <ChoiceControl {...props} />
    case "domain":
      return (
        <NativeSelect
          {...shared}
          className={SELECT}
          onChange={(event) => onChange(event.target.value)}
        >
          {(["business", "personal"] as const).map((kind) => (
            <NativeSelectOption key={kind} value={kind}>
              {DOMAIN_LABELS[kind]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )
    case "when":
      return <WhenControl {...props} />
    case "tags":
      return <TagsControl {...props} />
    case "checklist":
      return <ChecklistControl {...props} />
    default:
      return (
        <Input
          {...shared}
          type={
            field.type === "datetime"
              ? "datetime-local"
              : field.type === "date"
                ? "date"
                : "text"
          }
          inputMode={field.type === "list" ? "email" : undefined}
          className={`min-h-11 ${CHANGED}`}
          onChange={(event) => onChange(event.target.value)}
        />
      )
  }
}

/**
 * One designed field: its label and control. All day is a switch beside its label; Starts and
 * Ends of an all-day event are date pickers, since an all-day event has no time.
 */
export function QueueEditField({
  intentId,
  field,
  values,
  disabled,
  choices,
  onChange,
}: {
  intentId: string
  field: EditField
  values: Readonly<Record<string, string>>
  disabled: boolean
  /** The loaded options of a "choice" field. */
  choices?: ChoiceLoad
  onChange: (value: string) => void
}) {
  const id = `edit-${intentId}-${field.key}`
  const value = values[field.key] ?? field.initial
  const changed = isChanged(field, values)
  if (field.type === "toggle")
    return (
      <Field orientation="horizontal">
        <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
        <Switch
          id={id}
          checked={value === "true"}
          disabled={disabled}
          data-changed={changed}
          className="data-[changed=true]:border-foreground!"
          onCheckedChange={(checked) => onChange(String(checked))}
        />
      </Field>
    )
  if (field.type === "checklist")
    return (
      <FieldSet className="gap-2">
        <FieldLegend variant="label" className="mb-0">
          {field.label}
        </FieldLegend>
        <FieldControl
          id={id}
          field={field}
          value={value}
          changed={changed}
          disabled={disabled}
          onChange={onChange}
        />
        <UnseenNote text={checklistItems(value).join("\n")} />
      </FieldSet>
    )
  const dateOnly =
    field.followsAllDay === true && values[ALL_DAY_KEY] === "true"
  const shown: EditField = dateOnly ? { ...field, type: "date" } : field
  return (
    <Field>
      <FieldLabel
        id={`${id}-label`}
        htmlFor={id}
        className={field.type === "domain" ? "break-all" : undefined}
      >
        {field.label}
      </FieldLabel>
      <FieldControl
        id={id}
        field={shown}
        value={dateOnly ? value.slice(0, 10) : value}
        changed={changed}
        disabled={disabled}
        choices={choices}
        onChange={(next) =>
          onChange(
            dateOnly
              ? `${next}${value.length > 10 ? value.slice(10) : "T00:00"}`
              : next
          )
        }
      />
      <UnseenNote text={value} />
    </Field>
  )
}
