"use client"

import * as React from "react"

import {
  ACCESS_AREAS,
  AREA_WORDS,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { Textarea } from "@eido/ui/components/textarea"
import { Toggle } from "@eido/ui/components/toggle"
import {
  draftOf,
  EMPTY_GROUP,
  groupFrom,
  type GroupProblem,
} from "@/lib/access/group-draft"

const KINDS = [
  { kind: "person", label: "Person" },
  { kind: "company", label: "Company" },
  { kind: "topic", label: "Topic" },
] as const

const CHIP =
  "min-h-11 px-3.5 font-normal text-muted-foreground aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"

/** Adds a person, company or topic to draw lines from, or changes one. It only changes the draft. */
export function AccessGroupForm({
  rules,
  editing,
  onSave,
  onCancel,
}: {
  rules: GateAccessRules
  editing?: GateAccessGroup
  onSave: (group: GateAccessGroup) => void
  onCancel: () => void
}) {
  const id = React.useId()
  const heading = React.useRef<HTMLHeadingElement>(null)
  const [draft, setDraft] = React.useState(() =>
    editing === undefined ? EMPTY_GROUP : draftOf(editing)
  )
  const [problem, setProblem] = React.useState<GroupProblem | null>(null)
  React.useEffect(() => heading.current?.focus(), [])
  const topic = draft.kind === "topic"

  const wrong = (field: GroupProblem["field"]) =>
    problem?.field === field ? (
      <FieldError id={`${id}-${field}-problem`}>{problem.message}</FieldError>
    ) : null
  const described = (field: GroupProblem["field"]) =>
    problem?.field === field
      ? {
          "aria-invalid": true,
          "aria-describedby": `${id}-${field}-problem`,
        }
      : {}

  return (
    <form
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        const result = groupFrom(draft, rules, editing)
        if ("group" in result) onSave(result.group)
        else setProblem(result.problem)
      }}
    >
      <h2
        id={`${id}-title`}
        ref={heading}
        tabIndex={-1}
        className="text-lg font-semibold outline-none"
      >
        {editing === undefined ? "Add to the graph" : `Change ${editing.name}`}
      </h2>
      {editing === undefined ? (
        <div role="group" aria-label="Kind" className="flex flex-wrap gap-1.5">
          {KINDS.map(({ kind, label }) => (
            <Toggle
              key={kind}
              variant="outline"
              pressed={draft.kind === kind}
              onPressedChange={() => {
                setDraft({ ...draft, kind })
                setProblem(null)
              }}
              className={CHIP}
            >
              {label}
            </Toggle>
          ))}
        </div>
      ) : null}
      <Field data-invalid={problem?.field === "name" || undefined}>
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input
          id={`${id}-name`}
          value={draft.name}
          maxLength={80}
          autoComplete="off"
          className="h-11"
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          {...described("name")}
        />
        {wrong("name")}
      </Field>
      {topic ? (
        <>
          <Field>
            <FieldLabel htmlFor={`${id}-about`}>What belongs to it</FieldLabel>
            <Input
              id={`${id}-about`}
              value={draft.about}
              maxLength={300}
              autoComplete="off"
              className="h-11"
              onChange={(event) =>
                setDraft({ ...draft, about: event.target.value })
              }
            />
            <FieldDescription>
              A few words help. It’s still a guess.
            </FieldDescription>
          </Field>
          <Field data-invalid={problem?.field === "areas" || undefined}>
            <span id={`${id}-areas`} className="text-sm font-medium">
              Look in
            </span>
            <div
              role="group"
              aria-labelledby={`${id}-areas`}
              className="flex flex-wrap gap-1.5"
            >
              {ACCESS_AREAS.map((area) => {
                const on = draft.areas.includes(area)
                return (
                  <Toggle
                    key={area}
                    variant="outline"
                    pressed={on}
                    onPressedChange={() =>
                      setDraft({
                        ...draft,
                        areas: on
                          ? draft.areas.filter((one) => one !== area)
                          : [...draft.areas, area],
                      })
                    }
                    className={CHIP}
                  >
                    {AREA_WORDS[area]}
                  </Toggle>
                )
              })}
            </div>
            {wrong("areas")}
          </Field>
        </>
      ) : (
        <Field data-invalid={problem?.field === "match" || undefined}>
          <FieldLabel htmlFor={`${id}-match`}>
            Email addresses, domains or phone numbers
          </FieldLabel>
          <Textarea
            id={`${id}-match`}
            value={draft.match}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="name@example.com"
            onChange={(event) =>
              setDraft({ ...draft, match: event.target.value })
            }
            {...described("match")}
          />
          {wrong("match")}
        </Field>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11">
          {editing === undefined ? "Add" : "Done"}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  )
}
