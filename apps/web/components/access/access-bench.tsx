"use client"

import * as React from "react"
import { ChevronDown } from "lucide-react"

import {
  AREA_WORDS,
  groupThing,
  HIDE_WORDS,
  TOPIC_CLOSES,
  type AccessArea,
  type AccessParty,
  type AccessTryAnswer,
  type AccessTryRequest,
  type GateAccessRules,
} from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Textarea } from "@eido/ui/components/textarea"
import type { AccessTry } from "@/lib/access/api"
import { areasOf, decidedBy, groupOf } from "@/lib/access/draft"
import { exampleFor } from "@/lib/access/examples"

/** Long enough that a drag, or a word being typed, asks the model once. */
export const TRY_AFTER_MS = 500

export type TryAccess = (
  request: AccessTryRequest,
  signal: AbortSignal
) => Promise<AccessTry>

type Segments = NonNullable<AccessTryAnswer["text"]>

/** Text the party gets, with a mark where something is hidden and what kind it is. */
function Shown({ segments }: { segments: Segments }) {
  return segments.map(({ text, hidden }, index) => {
    if (hidden === undefined)
      return <React.Fragment key={index}>{text}</React.Fragment>
    const kind =
      hidden === "secret" ? "Password or code, always" : HIDE_WORDS[hidden]
    return (
      <span
        key={index}
        title={kind}
        className="rounded bg-primary px-1.5 py-px text-xs whitespace-nowrap text-primary-foreground"
      >
        hidden<span className="sr-only">: {kind}</span>
      </span>
    )
  })
}

function Answer({ answer }: { answer: AccessTryAnswer }) {
  switch (answer.gets) {
    case "nothing":
      return "Nothing. Not even that it exists."
    case "count":
      return "Only that something’s there."
    case "withheld":
      return "Only that something’s there. Its subject is sensitive."
    case "view":
      return (
        <div className="flex flex-col gap-1.5">
          {answer.who === undefined ? null : (
            <p className="font-medium">
              <Shown segments={answer.who} />
            </p>
          )}
          {answer.about === undefined ? null : (
            <p>
              <Shown segments={answer.about} />
            </p>
          )}
          {answer.text === undefined ? null : (
            <p className="whitespace-pre-line">
              <Shown segments={answer.text} />
            </p>
          )}
          {answer.summarized ? (
            <Badge variant="outline" className="self-start">
              Summary
            </Badge>
          ) : null}
        </div>
      )
  }
}

/** The topics the model on the Mac saw in the text, and how sure it was. */
function matchesOf(
  answer: AccessTryAnswer,
  rules: GateAccessRules,
  thing: string
): string[] {
  const name = (id: string) =>
    rules.groups.find((group) => group.id === id)?.name
  return [
    ...answer.matches.topics.flatMap(({ group, sure }) => {
      const known = name(group)
      return known !== undefined &&
        (sure >= TOPIC_CLOSES || groupThing(group) === thing)
        ? [`${known} · ${String(sure)}% sure`]
        : []
    }),
    ...answer.matches.unjudged.flatMap((group) => {
      const known = name(group)
      return known === undefined ? [] : [`${known} · not judged yet`]
    }),
    ...(answer.sensitive ? ["Sensitive"] : []),
  ]
}

/** Asks the Mac what the party gets, a moment after the last change, and forgets older answers. */
function useTry(
  request: AccessTryRequest,
  onTry: TryAccess
): {
  answer: AccessTryAnswer | null
  problem: "busy" | "error" | null
  asking: boolean
  retry: () => void
} {
  const [state, setState] = React.useState<{
    for: string
    outcome: AccessTry | null
    last: AccessTryAnswer | null
  }>({ for: "", outcome: null, last: null })
  const [attempt, setAttempt] = React.useState(0)
  const latest = React.useRef({ request, onTry })
  React.useEffect(() => {
    latest.current = { request, onTry }
  })
  const key = `${String(attempt)} ${JSON.stringify(request)}`
  const empty = request.text.trim() === ""
  React.useEffect(() => {
    if (empty) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const { request: now, onTry: ask } = latest.current
      void ask(now, controller.signal).then((outcome) => {
        if (controller.signal.aborted) return
        setState((old) => ({
          for: key,
          outcome,
          last: outcome.status === "ready" ? outcome.answer : old.last,
        }))
      })
    }, TRY_AFTER_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, empty])
  const settled = state.for === key ? state.outcome : null
  return {
    answer: state.last,
    problem:
      settled === null || settled.status === "ready"
        ? null
        : settled.status === "busy"
          ? "busy"
          : "error",
    asking: !empty && settled === null,
    retry: () => setAttempt((n) => n + 1),
  }
}

/**
 * What the party would get of a text, under the rules on screen. The real models, hiding and rules
 * on the Mac answer; nothing typed here is kept. It starts from an example, marked as one.
 */
export function AccessBench({
  rules,
  thing,
  area,
  party,
  onTry,
  onArea,
}: {
  rules: GateAccessRules
  thing: string
  area: AccessArea
  party: AccessParty
  onTry: TryAccess
  /** Looks at the group in another area. */
  onArea: (area: AccessArea) => void
}) {
  const id = React.useId()
  const group = groupOf(rules, thing)
  const example = exampleFor(area, group)
  const [typed, setTyped] = React.useState<Partial<typeof example>>({})
  const sample = { ...example, ...typed }
  const own = Object.keys(typed).length > 0
  const { answer, problem, asking, retry } = useTry(
    {
      area,
      ...(sample.who.trim() === "" ? {} : { who: sample.who }),
      ...(sample.about.trim() === "" ? {} : { about: sample.about }),
      text: sample.text,
      rules,
      party: party.id,
    },
    onTry
  )
  const areas = group === undefined ? [] : areasOf(group)
  const found = answer === null ? [] : matchesOf(answer, rules, thing)
  const field = (
    name: "who" | "about",
    label: string,
    maxLength: number
  ): React.ReactNode => (
    <Field>
      <FieldLabel htmlFor={`${id}-${name}`}>{label}</FieldLabel>
      <Input
        id={`${id}-${name}`}
        value={sample[name]}
        maxLength={maxLength}
        autoComplete="off"
        className="h-11"
        onChange={(event) => setTyped({ ...typed, [name]: event.target.value })}
      />
    </Field>
  )

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-2 text-sm"
    >
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h3 id={`${id}-title`} className="font-medium">
          What {party.name} gets
        </h3>
        {areas.length > 1 ? (
          <NativeSelect
            aria-label="Example from"
            value={area}
            onChange={(event) => {
              const next = areas.find((one) => one === event.target.value)
              if (next !== undefined) onArea(next)
            }}
          >
            {areas.map((one) => (
              <NativeSelectOption key={one} value={one}>
                {AREA_WORDS[one]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : null}
      </div>
      <div
        aria-busy={asking}
        className="min-h-20 rounded-xl bg-muted px-3.5 py-3 leading-relaxed wrap-anywhere"
      >
        {problem !== null ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert">
              {problem === "busy"
                ? "The model on your Mac isn’t ready."
                : "The test did not run."}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={retry}
            >
              Try again
            </Button>
          </div>
        ) : answer === null ? (
          <p className="text-muted-foreground">
            {asking ? "Testing on your Mac…" : "Type a text to test."}
          </p>
        ) : (
          <div className={asking ? "opacity-60" : undefined}>
            <Answer answer={answer} />
          </div>
        )}
        <p role="status" className="sr-only">
          {problem !== null
            ? ""
            : asking
              ? "Testing on your Mac…"
              : answer === null
                ? ""
                : "Tested."}
        </p>
      </div>
      {answer === null || problem !== null ? null : (
        <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
          <p>{decidedBy(rules, answer, true)}</p>
          {found.length === 0 ? null : (
            <ul aria-label="Found in it" className="flex flex-wrap gap-1">
              {found.map((one) => (
                <li key={one}>
                  <Badge variant="secondary">{one}</Badge>
                </li>
              ))}
            </ul>
          )}
          {answer.password ? (
            <p className="border-l-2 border-primary py-0.5 pl-3 text-sm text-foreground">
              There’s a password in this. A password manager is a safer place
              for it.
            </p>
          ) : null}
        </div>
      )}
      <Collapsible>
        <CollapsibleTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="group/try -ml-2.5 min-h-11 text-muted-foreground"
            />
          }
        >
          {own ? "Your text" : "This is an example. Try your own"}
          <ChevronDown
            aria-hidden
            className="transition-transform group-data-panel-open/try:rotate-180 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-3 pt-1">
          {field("who", "From", 200)}
          {field("about", "Subject", 300)}
          <Field>
            <FieldLabel htmlFor={`${id}-text`}>Text</FieldLabel>
            <Textarea
              id={`${id}-text`}
              value={sample.text}
              maxLength={8000}
              onChange={(event) =>
                setTyped({ ...typed, text: event.target.value })
              }
            />
          </Field>
          {own ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 self-start"
              onClick={() => setTyped({})}
            >
              Back to the example
            </Button>
          ) : null}
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}
