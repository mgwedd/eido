"use client"

import * as React from "react"

import {
  ACCESS_AREAS,
  AREA_WORDS,
  SENDER_KINDS,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Field, FieldError, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { Textarea } from "@eido/ui/components/textarea"
import { Toggle } from "@eido/ui/components/toggle"
import { CHIP } from "@/components/access/access-controls"
import { InfoTip } from "@/components/info-tip"
import { useUnsavedWork } from "@/components/things/context"
import {
  draftOf,
  EMPTY_GROUP,
  groupFrom,
  type GroupDraft,
  type GroupProblem,
} from "@/lib/access/group-draft"

const KINDS = [
  { kind: "sender", label: "Kind of sender" },
  { kind: "topic", label: "Topic" },
  { kind: "company", label: "Company" },
  { kind: "person", label: "Person" },
] as const

/**
 * Adds a kind of sender, topic, company or person to draw lines from, or changes one. It only
 * changes the draft.
 */
export function AccessGroupForm({
  rules,
  editing,
  fills,
  name = "",
  onSave,
  onCancel,
}: {
  rules: GateAccessRules
  editing?: GateAccessGroup
  /** The blank of a sentence it is for. */
  fills?: "topic" | "who"
  /** What was typed where it was not found. */
  name?: string
  onSave: (group: GateAccessGroup) => void
  onCancel: () => void
}) {
  const id = React.useId()
  const heading = React.useRef<HTMLHeadingElement>(null)
  const [draft, setDraft] = React.useState<GroupDraft>(() => {
    if (editing !== undefined) return draftOf(editing)
    const empty = { ...EMPTY_GROUP, name }
    if (fills === "topic" || (fills === undefined && name !== ""))
      return { ...empty, kind: "topic" }
    return fills === "who" ? { ...empty, kind: "company" } : empty
  })
  const [first] = React.useState(draft)
  useUnsavedWork(draft !== first)
  const [problem, setProblem] = React.useState<GroupProblem | null>(null)
  React.useEffect(() => heading.current?.focus(), [])
  const topic = draft.kind === "topic"
  // The sentence lists the kinds of sender itself.
  const kinds = KINDS.filter(({ kind }) =>
    fills === undefined
      ? true
      : fills === "topic"
        ? kind === "topic"
        : kind === "company" || kind === "person"
  )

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
        {editing !== undefined
          ? `Change ${editing.name}`
          : fills === "topic"
            ? "Add a topic"
            : fills === "who"
              ? "Add someone"
              : "What do you want to add?"}
      </h2>
      {editing === undefined && kinds.length > 1 ? (
        <div role="group" aria-label="Kind" className="flex flex-wrap gap-1.5">
          {kinds.map(({ kind, label }) => (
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
      {draft.kind === "sender" ? (
        <Field data-invalid={problem?.field === "sender" || undefined}>
          <div
            role="group"
            aria-label="Which kind of sender"
            className="flex flex-wrap gap-1.5"
            {...described("sender")}
          >
            {SENDER_KINDS.map(({ id: kind, name }) => (
              <Toggle
                key={kind}
                variant="outline"
                pressed={draft.sender === kind}
                onPressedChange={() => {
                  setDraft({ ...draft, sender: kind })
                  setProblem(null)
                }}
                className={CHIP}
              >
                {name}
              </Toggle>
            ))}
          </div>
          {wrong("sender")}
        </Field>
      ) : (
        <Field data-invalid={problem?.field === "name" || undefined}>
          <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
          <Input
            id={`${id}-name`}
            value={draft.name}
            maxLength={80}
            autoComplete="off"
            className="h-11"
            onChange={(event) =>
              setDraft({ ...draft, name: event.target.value })
            }
            {...described("name")}
          />
          {wrong("name")}
        </Field>
      )}
      {topic ? (
        <>
          <Field>
            <div className="flex items-center gap-1">
              <FieldLabel htmlFor={`${id}-about`}>
                What belongs to it
              </FieldLabel>
              <InfoTip label="About what belongs to it">
                A few words help the model on your Mac. It’s still a guess.
              </InfoTip>
            </div>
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
          </Field>
          <Field data-invalid={problem?.field === "areas" || undefined}>
            <span id={`${id}-areas`} className="text-sm font-medium">
              Look for it in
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
      ) : draft.kind === "sender" ? null : (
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
