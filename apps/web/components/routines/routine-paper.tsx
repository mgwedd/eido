"use client"

import * as React from "react"

import { dateInWords, type BlankFacts } from "@eido/schemas"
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

/** An email of a routine as it would stand on the day of a run. */
export function RoutinePaper({
  step,
  facts,
}: {
  step: Step<"email">
  facts: BlankFacts
}) {
  const label = `As it would be on ${dateInWords(facts.date)}`
  return (
    <figure className="flex flex-col gap-1.5">
      <figcaption className="text-sm text-muted-foreground">{label}</figcaption>
      <div className="rounded-xl border">
        <dl className="divide-y">
          <Line label="To">
            <Addresses list={step.to} />
          </Line>
          {step.cc === undefined ? null : (
            <Line label="Copy to">
              <Addresses list={step.cc} />
            </Line>
          )}
          <Line label="Subject">
            <Filled text={step.subject} facts={facts} />
          </Line>
        </dl>
        <p className="border-t px-3.5 py-2.5 [overflow-wrap:anywhere] whitespace-pre-wrap">
          <Filled text={step.body} facts={facts} />
        </p>
      </div>
    </figure>
  )
}
