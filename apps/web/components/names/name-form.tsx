"use client"

import * as React from "react"

import type { GateAccessGroup, GateAccessView } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Field, FieldError, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Exact, UnseenNote } from "@/components/exact"
import { useUnsavedWork } from "@/components/things/context"
import {
  kindOf,
  planFor,
  READERS,
  type NameDraft,
  type NamePlan,
} from "@/lib/names/shown"

type Problem = Extract<NamePlan, { problem: unknown }>["problem"]

/** What the passkey opens. It stays in view, since a tooltip would hide what is signed. */
function Opens({ draft, plan }: { draft: NameDraft; plan: NamePlan }) {
  if ("group" in plan && plan.known)
    return (
      <>
        In your access rules as <Exact>{plan.group.name}</Exact>, with{" "}
        <Exact>{plan.group.match.join(", ")}</Exact>. {READERS} will see the
        name for all of these.
      </>
    )
  return kindOf(draft.entry) === "company"
    ? `${READERS} will always see this company’s name. People who write from it stay hidden.`
    : `${READERS} will always see this name, also where people are hidden.`
}

/** Adds someone whose real name always shows. It opens a name, so it takes the passkey. */
export function NameForm({
  view,
  title,
  start,
  fixed = false,
  busy,
  locked,
  onSign,
  onCancel,
}: {
  view: GateAccessView
  title: string
  start: NameDraft
  /** The address is that of the row it is in. */
  fixed?: boolean
  /** Its own passkey is being waited for. */
  busy: boolean
  /** Something else in the card is under way. */
  locked: boolean
  onSign: (group: GateAccessGroup) => void
  onCancel: () => void
}) {
  const id = React.useId()
  const heading = React.useRef<HTMLHeadingElement>(null)
  const [first] = React.useState(start)
  const [draft, setDraft] = React.useState(first)
  useUnsavedWork(draft !== first)
  const [problem, setProblem] = React.useState<Problem | null>(null)
  React.useEffect(() => heading.current?.focus(), [])
  const plan = planFor(draft, view.rules)

  const change = (next: Partial<NameDraft>) => {
    setDraft({ ...draft, ...next })
    setProblem(null)
  }
  const wrong = (field: Problem["field"]) =>
    problem?.field === field ? (
      <FieldError id={`${id}-${field}-problem`}>{problem.message}</FieldError>
    ) : null
  const described = (field: Problem["field"]) =>
    problem?.field === field
      ? { "aria-invalid": true, "aria-describedby": `${id}-${field}-problem` }
      : {}

  return (
    <form
      aria-labelledby={`${id}-title`}
      className="flex max-w-md flex-col gap-3 pb-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (busy || locked) return
        if ("problem" in plan) setProblem(plan.problem)
        else onSign(plan.group)
      }}
    >
      <h4
        id={`${id}-title`}
        ref={heading}
        tabIndex={-1}
        className="font-medium break-words outline-none"
      >
        <Exact>{title}</Exact>
      </h4>
      <Field data-invalid={problem?.field === "name" || undefined}>
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input
          id={`${id}-name`}
          value={draft.name}
          maxLength={80}
          autoComplete="off"
          disabled={busy}
          className="h-11"
          onChange={(event) => change({ name: event.target.value })}
          {...described("name")}
        />
        <UnseenNote text={draft.name} />
        {wrong("name")}
      </Field>
      {fixed ? (
        wrong("match")
      ) : (
        <Field data-invalid={problem?.field === "match" || undefined}>
          <FieldLabel htmlFor={`${id}-match`}>
            Email address, phone number or domain
          </FieldLabel>
          <Input
            id={`${id}-match`}
            value={draft.entry}
            maxLength={254}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="name@example.com"
            disabled={busy}
            className="h-11"
            onChange={(event) => change({ entry: event.target.value })}
            {...described("match")}
          />
          {wrong("match")}
        </Field>
      )}
      <p className="text-sm break-words">
        <Opens draft={draft} plan={plan} />
        {view.chosen
          ? null
          : " This also signs the access rules you have now, as they are."}
      </p>
      <div className="flex flex-wrap gap-2">
        <ConfirmButton
          type="submit"
          strength="passkey"
          action="Always show"
          busy={busy}
          disabled={locked}
          className="min-h-11"
        />
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  )
}
