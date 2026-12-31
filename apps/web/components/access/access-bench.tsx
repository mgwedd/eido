"use client"

import * as React from "react"
import { ChevronDown, EyeOff } from "lucide-react"

import {
  AREA_WORDS,
  groupThing,
  HIDE_WORDS,
  mostAct,
  noWider,
  TOPIC_CLOSES,
  TOPIC_OPENS,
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
import { SignInLink } from "@/components/access/access-bar"
import { ReadProblem } from "@/components/day-section"
import { InfoTip } from "@/components/info-tip"
import { ProblemLine } from "@/components/trace-lines"
import type { AccessTry } from "@/lib/access/api"
import {
  areasFor,
  decidedBy,
  levelAt,
  partsOf,
  placeOf,
  type AccessPair,
} from "@/lib/access/draft"
import {
  EXAMPLE_PARTY,
  EXAMPLE_RULES,
  exampleFor,
  TOPIC_EXAMPLES,
  type AccessSample,
} from "@/lib/access/examples"

/** Long enough that a drag, or a word being typed, asks the model once. */
export const TRY_AFTER_MS = 500

export type TryAccess = (
  request: AccessTryRequest,
  signal: AbortSignal
) => Promise<AccessTry>

type Segments = NonNullable<AccessTryAnswer["text"]>

/** Text the party gets, with a mark that says what kind of thing is hidden there. */
function Shown({ segments }: { segments: Segments }) {
  return segments.map(({ text, hidden }, index) =>
    hidden === undefined ? (
      <React.Fragment key={index}>{text}</React.Fragment>
    ) : (
      <span
        key={index}
        className="inline-flex items-center gap-1 rounded bg-primary px-1.5 text-xs whitespace-nowrap text-primary-foreground"
      >
        <EyeOff aria-hidden className="size-3" />
        <span className="sr-only">hidden: </span>
        {hidden === "secret" ? "Password or code" : HIDE_WORDS[hidden]}
      </span>
    )
  )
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

/**
 * For a model eido can ask: this one item word for word as it would leave the Mac, though not the
 * whole request, which has the question in it too. Drawn as text only.
 */
function Sends({ text }: { text: string }) {
  const id = React.useId()
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <h4 id={id} className="font-medium">
          How this item would be sent
        </h4>
        <InfoTip label="What the words in capitals stand for">
          A word such as PERSON_ABCDEF stands for a detail. It is put back into
          the answer on your Mac, and nowhere else.
        </InfoTip>
      </div>
      {/* It scrolls, so the keyboard has to reach it. */}
      <pre
        role="region"
        aria-labelledby={id}
        tabIndex={0}
        className="max-h-80 overflow-y-auto rounded-xl border px-3.5 py-3 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30"
      >
        {text}
      </pre>
      <p className="text-xs text-muted-foreground">
        Your question is sent too, with the same details hidden. This is a test.
        Nothing was sent.
      </p>
    </div>
  )
}

/** How sure the model has to be of the rule's own topic, and what the rule does then. */
function neededFor(
  rules: GateAccessRules,
  { thing, party }: AccessPair,
  area: AccessArea
): string | undefined {
  const here = placeOf(rules, thing, area)
  const { topic } = partsOf(rules, thing) ?? {}
  if (topic === undefined) return undefined
  const level = levelAt(rules, here, party)
  const without = levelAt(
    rules,
    { ...here, groups: here.groups.filter(({ id }) => id !== topic.id) },
    party
  )
  return noWider(level, without)
    ? `closes from ${String(TOPIC_CLOSES)}%`
    : `opens from ${String(TOPIC_OPENS)}%`
}

/** The topics the model on the Mac saw in the text, and how sure it was. */
function matchesOf(
  answer: AccessTryAnswer,
  rules: GateAccessRules,
  topic: string | undefined,
  needed: string | undefined
): string[] {
  const name = (id: string) =>
    rules.groups.find((group) => group.id === id)?.name
  const own = (id: string) =>
    id === topic && needed !== undefined ? `, ${needed}` : ""
  return [
    ...answer.matches.topics.flatMap(({ group, sure }) => {
      const known = name(group)
      return known !== undefined && (sure >= TOPIC_CLOSES || group === topic)
        ? [`${known} · ${String(sure)}% sure${own(group)}`]
        : []
    }),
    ...answer.matches.unjudged.flatMap((group) => {
      const known = name(group)
      return known === undefined
        ? []
        : [`${known} · not judged yet${own(group)}`]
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
  problem: Exclude<AccessTry["status"], "ready"> | null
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
      settled === null || settled.status === "ready" ? null : settled.status,
    asking: !empty && settled === null,
    retry: () => setAttempt((n) => n + 1),
  }
}

const PROBLEMS = {
  busy: "The model on your Mac isn’t ready.",
  expired: "Your session ended.",
  error: "The test did not run.",
} as const

/** What the Mac answered, or why there is no answer. */
function Result({
  outcome: { answer, problem, asking, retry },
  rules,
  pair,
  area,
}: {
  outcome: ReturnType<typeof useTry>
  rules: GateAccessRules
  /** The rule tested: how sure the model is of its own topic always shows. */
  pair: AccessPair
  area: AccessArea
}) {
  const topic = partsOf(rules, pair.thing)?.topic?.id
  const found =
    answer === null
      ? []
      : matchesOf(answer, rules, topic, neededFor(rules, pair, area))
  return (
    <>
      <div
        aria-busy={asking}
        className="min-h-20 rounded-xl bg-muted px-3.5 py-3 leading-relaxed wrap-anywhere"
      >
        {problem !== null ? (
          problem === "expired" ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ProblemLine>{PROBLEMS[problem]}</ProblemLine>
              <SignInLink />
            </div>
          ) : (
            <ReadProblem text={PROBLEMS[problem]} onRetry={retry} />
          )
        ) : answer === null ? (
          <p>{asking ? "Testing on your Mac…" : "Type a text to test."}</p>
        ) : (
          <Answer answer={answer} />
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
          <p>{decidedBy(rules, answer, mostAct(pair.party, area) > 0)}</p>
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
      {answer?.sends === undefined || problem !== null ? null : (
        <Sends text={answer.sends} />
      )}
    </>
  )
}

/** The owner's rule on a text: an example of the area, or one they type. */
function OwnTest({
  rules,
  thing,
  area,
  party,
  onTry,
  onArea,
}: AccessBenchProps) {
  const id = React.useId()
  const parts = partsOf(rules, thing) ?? {}
  const { senderKinds, ...example } = exampleFor(area, parts, rules.groups)
  const [typed, setTyped] = React.useState<Partial<AccessSample>>({})
  const sample = { ...example, ...typed }
  const own = Object.keys(typed).length > 0
  const outcome = useTry(
    {
      area,
      ...(sample.who.trim() === "" ? {} : { who: sample.who }),
      // Of someone the owner typed, the Mac knows better.
      ...(typed.who === undefined && senderKinds !== undefined
        ? { senderKinds }
        : {}),
      ...(sample.about.trim() === "" ? {} : { about: sample.about }),
      text: sample.text,
      rules,
      party: party.id,
    },
    onTry
  )
  // One area's own rule is tested there.
  const areas =
    parts.topic === undefined && parts.who === undefined ? [] : areasFor(parts)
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
    <>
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
      <Result
        outcome={outcome}
        rules={rules}
        pair={{ thing, party: party.id }}
        area={area}
      />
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
          {own ? "Your text" : "Example. Try your own"}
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
    </>
  )
}

/** A made-up rule on a made-up text: one outside agent, open for one topic and shut for another. */
function TopicTest({
  example,
  onTry,
}: {
  example: (typeof TOPIC_EXAMPLES)[number]
  onTry: TryAccess
}) {
  const { who, about, text, says, id } = example
  const outcome = useTry(
    {
      area: "email",
      who,
      about,
      text,
      rules: EXAMPLE_RULES,
      party: EXAMPLE_PARTY.id,
    },
    onTry
  )
  return (
    <>
      <p>{says}</p>
      <Result
        outcome={outcome}
        rules={EXAMPLE_RULES}
        pair={{
          thing: groupThing(id, { area: "email" }),
          party: EXAMPLE_PARTY.id,
        }}
        area="email"
      />
      <p className="text-xs text-muted-foreground">
        A made-up rule, agent and email.
      </p>
    </>
  )
}

const OWN = "own"

type AccessBenchProps = {
  rules: GateAccessRules
  thing: string
  area: AccessArea
  party: AccessParty
  onTry: TryAccess
  /** Looks at the group in another area. */
  onArea: (area: AccessArea) => void
}

/**
 * What the party would get of a text, under the rules on screen. The real models, hiding and rules
 * on the Mac answer; nothing typed here is kept. It starts from an example, marked as one, and can
 * show a made-up rule for one topic instead.
 */
export function AccessBench(props: AccessBenchProps) {
  const id = React.useId()
  const [shown, setShown] = React.useState(OWN)
  const example = TOPIC_EXAMPLES.find((one) => one.id === shown)
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-2 text-sm"
    >
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-2">
        <h3 id={`${id}-title`} className="font-medium">
          Test: what{" "}
          {example === undefined ? props.party.name : "an outside agent"} gets
        </h3>
        <NativeSelect
          aria-label="Rule to test"
          value={shown}
          onChange={(event) => setShown(event.target.value)}
        >
          <NativeSelectOption value={OWN}>This rule</NativeSelectOption>
          {TOPIC_EXAMPLES.map(({ id: one, name }) => (
            <NativeSelectOption key={one} value={one}>
              {`Example: ${name.toLowerCase()}`}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {example === undefined ? (
        <OwnTest {...props} />
      ) : (
        <TopicTest key={example.id} example={example} onTry={props.onTry} />
      )}
    </section>
  )
}
