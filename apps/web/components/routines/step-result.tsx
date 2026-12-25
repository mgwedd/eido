"use client"

import * as React from "react"

import {
  ROUTINE_WHY_WORDS,
  type GateRoutineStep,
  type RoutineWhy,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { BriefCitation } from "@/components/brief-citation"
import { Exact } from "@/components/exact"
import { useOpenThing } from "@/components/things/context"
import { MarkColumn, type Mark } from "@/components/things/marks"
import { thingHref, type ThingKind, type ThingParams } from "@/lib/things"

// What one step of a routine came to, the same for a run and for a try.

/** One line under a routine: its mark, what it says, and more under that. */
export function MarkedLine({
  mark,
  title,
  children,
}: {
  mark: Mark
  title: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div className="flex items-start gap-3">
      <MarkColumn mark={mark} />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <div className="max-w-full font-medium break-words">{title}</div>
        {children}
      </div>
    </div>
  )
}

/** The rule that decides a step and the connection it uses, as those cards are told of them. */
function placeOf(step: GateRoutineStep | undefined): {
  rule: ThingParams
  connection: ThingParams
} {
  switch (step?.do) {
    case "email":
      return {
        rule: { thing: "area:email" },
        connection: { connector: step.account },
      }
    case "todo":
      return {
        rule: { thing: "area:todos" },
        connection: { connector: "things" },
      }
    default:
      return { rule: {}, connection: {} }
  }
}

/** Where a step that did not run can be put right. Nothing for what passes by itself. */
function nextStep(
  why: RoutineWhy,
  step: GateRoutineStep | undefined
): { label: string; kind: ThingKind; params: ThingParams } | undefined {
  const params = placeOf(step)
  switch (why) {
    case "rules":
      return {
        label: "Open the rule",
        kind: "access",
        params: { ...params.rule, party: "eido" },
      }
    case "connection":
    case "account":
      return {
        label: "Open connections",
        kind: "connections",
        params: params.connection,
      }
    case "model":
      return { label: "Open AI model", kind: "model", params: {} }
    case "stopped":
    case "limit":
    case "failed":
      return undefined
  }
}

/** Why a step did not run, and the one place where that can change. */
export function NotRun({
  why = "failed",
  step,
}: {
  why?: RoutineWhy
  /** The step as the routine has it now. */
  step: GateRoutineStep | undefined
}) {
  const open = useOpenThing()
  const next = nextStep(why, step)
  return (
    <>
      <p>{ROUTINE_WHY_WORDS[why]}.</p>
      {next === undefined ? null : (
        <Button
          variant="outline"
          className="mt-1 min-h-11"
          onClick={() => open(next.kind, next.params)}
        >
          {next.label}
        </Button>
      )}
    </>
  )
}

/** The marks a model puts behind what it read, with the space before each. */
const withoutMarks = (text: string): string => text.replace(/\s*\[M\d+\]/g, "")

/**
 * What `ask` found, with a way to each document it names. The words are the model's, from what it
 * read, so they are text and nothing else: only a document core named beside them can be opened.
 */
export function Answer({
  text,
  documentIds = [],
}: {
  text: string
  /** What its marks stand for. Without them, as in a try, the marks lead nowhere and are left out. */
  documentIds?: readonly string[]
}) {
  const shown = documentIds.length === 0 ? withoutMarks(text) : text
  return (
    <p className="max-w-full [overflow-wrap:anywhere] whitespace-pre-wrap">
      {shown.split("\n").map((line, row) => (
        <React.Fragment key={row}>
          {row === 0 ? "" : "\n"}
          {line.split(/(\[M\d+\])/).map((piece, at) => {
            const number = Number(/^\[M(\d+)\]$/.exec(piece)?.[1])
            const documentId = documentIds[number - 1]
            return documentId === undefined ? (
              <Exact key={at}>{piece}</Exact>
            ) : (
              <BriefCitation
                key={at}
                number={number}
                text={withoutMarks(line)}
                documentId={documentId}
                href={thingHref("document", { id: documentId })}
              />
            )
          })}
        </React.Fragment>
      ))}
    </p>
  )
}
