"use client"

import * as React from "react"

import { dateInWords, stepInWords, type BlankFacts } from "@eido/schemas"
import { Exact } from "@/components/exact"
import type { Step } from "@/lib/routines/edit"
import { textPieces } from "@/lib/routines/shown"

/** The owner's text with its dates filled in, each under a dotted line. */
function Filled({ text, facts }: { text: string; facts: BlankFacts }) {
  return textPieces(text, facts).map(({ text: piece, date, wrong }, at) =>
    date === undefined ? (
      <Exact key={at}>{piece}</Exact>
    ) : (
      <mark
        key={at}
        data-wrong={wrong}
        className="border-b-2 border-dotted border-muted-foreground bg-transparent text-inherit data-wrong:border-wait data-wrong:text-wait"
      >
        <Exact>{piece}</Exact>
      </mark>
    )
  )
}

/** Every address, however many. */
function Addresses({ list }: { list: readonly string[] }) {
  return list.map((address, at) => (
    <React.Fragment key={at}>
      {at === 0 ? "" : ", "}
      <Exact>{address}</Exact>
    </React.Fragment>
  ))
}

function Line({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="flex gap-2 px-3.5 py-2.5">
      <dt className="shrink-0 text-sm leading-6 text-muted-foreground">
        {label}
      </dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  )
}

type Shown = Step<"email" | "todo" | "ask" | "write">

/** Whether the sentence already says all of a step: no more words, no dates to fill in. */
function saidWhole(step: Shown, facts: BlankFacts): boolean {
  const said = (text: string) =>
    stepInWords(step).includes(text) &&
    textPieces(text, facts).every(({ date }) => date === undefined)
  switch (step.do) {
    case "email":
      return false
    case "todo":
      return (
        step.notes === undefined &&
        step.dueInDays === undefined &&
        said(step.title)
      )
    case "ask":
      return said(step.question)
    case "write":
      return said(step.request)
  }
}

function Lines({ step, facts }: { step: Shown; facts: BlankFacts }) {
  const filled = (text: string) => <Filled text={text} facts={facts} />
  switch (step.do) {
    case "email":
      return (
        <>
          <Line label="To">
            <Addresses list={step.to} />
          </Line>
          {step.cc === undefined ? null : (
            <Line label="Copy to">
              <Addresses list={step.cc} />
            </Line>
          )}
          <Line label="Subject">{filled(step.subject)}</Line>
        </>
      )
    case "todo":
      return (
        <>
          <Line label="To-do">{filled(step.title)}</Line>
          {step.dueInDays === undefined ? null : (
            <Line label="Due">
              {filled(
                step.dueInDays === 0
                  ? "{date}"
                  : `{date+${String(step.dueInDays)}}`
              )}
            </Line>
          )}
        </>
      )
    case "ask":
      return <Line label="Look up">{filled(step.question)}</Line>
    case "write":
      return <Line label="Write">{filled(step.request)}</Line>
  }
}

/** A step of a routine as it would stand on the day of a run, when the sentence leaves some out. */
export function RoutinePaper({
  step,
  facts,
}: {
  step: Shown
  facts: BlankFacts
}) {
  if (saidWhole(step, facts)) return null
  const label = `As it would be on ${dateInWords(facts.date)}`
  const text =
    step.do === "email"
      ? step.body
      : step.do === "todo"
        ? step.notes
        : undefined
  return (
    <figure className="flex flex-col gap-1.5">
      <figcaption className="text-sm text-muted-foreground">{label}</figcaption>
      <div className="rounded-xl border">
        <dl className="divide-y">
          <Lines step={step} facts={facts} />
        </dl>
        {text === undefined ? null : (
          <p className="border-t px-3.5 py-2.5 [overflow-wrap:anywhere] whitespace-pre-wrap">
            <Filled text={text} facts={facts} />
          </p>
        )}
      </div>
    </figure>
  )
}
