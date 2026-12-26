"use client"

import * as React from "react"
import { FileText } from "lucide-react"
import Link from "next/link"

import type { GatePrepareApproval } from "@eido/schemas"
import { Fact, Facts, PayloadFields } from "@/components/approval-parts"
import { Exact } from "@/components/exact"
import { SortApprovalBody } from "@/components/inbox/sort-approval-body"
import { actOf } from "@/lib/queue/acts"
import {
  buildCard,
  otherFields,
  parseConfirmField,
  parsePayload,
  type ConfirmFieldCardData,
} from "@/lib/queue/card"
import { NO_TODOS, type ThingsTodos } from "@/lib/queue/todos"
import { thingHref } from "@/lib/things"
import { formatMoney } from "@/lib/transactions"

/**
 * What a body may draw from: the payload the passkey signs, never the note beside it. Who asked and
 * what the owner's rules leave of the replies to an email are the gate's own words.
 */
export type SignedIntent = Pick<
  GatePrepareApproval,
  "intentId" | "kind" | "payload"
> &
  Partial<Pick<GatePrepareApproval, "party" | "repliesMost">>

export type ApprovalBodyProps = {
  intent: SignedIntent
  /** Who it goes to, when that stands whole on the line above: one person is not named again. */
  said?: string
  /** What sets how much of the replies is heard, in place of the row that says it. */
  replies?: React.ReactNode
}

/** What is known around the payload: the time the list was read, and what Things calls a to-do. */
export type QueueFacts = { now: Date; todos: ThingsTodos }
const QueueFactsContext = React.createContext<QueueFacts | null>(null)
export const QueueFactsProvider = QueueFactsContext.Provider

/** The payload's own fields, whatever they are. A kind with no body of its own uses this. */
function FieldsBody({ intent, said, replies }: ApprovalBodyProps) {
  const facts = React.useContext(QueueFactsContext)
  const view = buildCard(intent.kind, intent.payload, facts?.now, intent)
  if (view === undefined) return null
  const act = actOf(intent.kind, intent.payload)
  return (
    <>
      <PayloadFields
        fields={view.fields.filter(
          (field) =>
            (field.label !== "To" || field.value !== said) &&
            (field.replies !== true || replies === undefined)
        )}
        todos={facts?.todos ?? NO_TODOS}
        to={act.sends || intent.kind === "email.draft" ? act.to : undefined}
      />
      {replies}
    </>
  )
}

/** "$250.00", "2026-11-01" or the words as they were read. */
export function confirmValueText(value: ConfirmFieldCardData["value"]): string {
  const { typed, raw } = value
  if (typed === undefined || typed === null) return raw
  if (typeof typed !== "object") return String(typed)
  // "CHF" has a hard space after it, which must not get into the box the owner corrects it in.
  return formatMoney(typed.amount_minor, typed.currency).replace("\u00A0", " ")
}

/** "Due date", from the field's own name. */
export function confirmFieldLabel(field: ConfirmFieldCardData["field"]) {
  const words = field.replace(/_/g, " ")
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}

/** What a confirm card leaves out, each with why. */
export const CONFIRM_NOT_SHOWN: Readonly<Record<string, string>> = {
  extractionId: "The number of the reading in eido's own store.",
  contextPackId: "The number of the context the reading was made with.",
  "source.messageId":
    "The id of the message the passage stands in; the link opens that message.",
}

const percent = (share: number) => `${String(Math.round(share * 100))}%`

/** A value eido read and is not sure of, with the way to the passage it read. */
function ConfirmFieldBody({ intent }: ApprovalBodyProps) {
  const data = parseConfirmField(intent.payload)
  if (data === undefined) return <FieldsBody intent={intent} />
  const { source, value } = data
  const shown = confirmValueText(value)
  const passage = [
    data.documentTitle ?? "Document",
    source.page === undefined ? undefined : `page ${String(source.page)}`,
    source.line === undefined ? undefined : `line ${String(source.line)}`,
  ]
    .filter((part) => part !== undefined)
    .join(", ")
  return (
    <>
      <div className="flex flex-col">
        <span className="text-sm text-muted-foreground">
          {confirmFieldLabel(data.field)}
        </span>
        <span className="text-2xl font-semibold tracking-tight break-words">
          <Exact>{shown}</Exact>
        </span>
      </div>
      <Facts>
        {value.raw === shown ? null : (
          <Fact label="Written">{`“${value.raw}”`}</Fact>
        )}
        <Fact label="Read in">
          <Link
            href={thingHref("document", {
              id: source.docSha256,
              start: String(source.start),
              end: String(source.end),
              ...(source.page === undefined
                ? {}
                : { page: String(source.page) }),
              ...(source.line === undefined
                ? {}
                : { line: String(source.line) }),
            })}
            className="inline-flex min-h-11 max-w-full items-center gap-1.5 underline underline-offset-4 @md:min-h-0"
          >
            <FileText aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 break-words">
              <Exact>{passage}</Exact>
            </span>
          </Link>
        </Fact>
        {data.documentSource === undefined ? null : (
          <Fact label="From">{data.documentSource}</Fact>
        )}
        <Fact label="Sure">
          {percent(data.confidence)}, asks below {percent(data.threshold)}
        </Fact>
        {data.contextSources === undefined ||
        data.contextSources.length === 0 ? null : (
          <Fact label="Context">{data.contextSources.join(", ")}</Fact>
        )}
        {otherFields(
          intent.kind,
          parsePayload(intent.payload)?.beside ?? {}
        ).map((field) => (
          <Fact key={field.label} label={field.label}>
            {field.value}
          </Fact>
        ))}
      </Facts>
    </>
  )
}

/**
 * The kinds with a body of their own. To give a kind one, add a line: a component that draws the
 * payload of `intent`, and calls `useFolded` for whatever it does not show at once. One that reads
 * more than the payload before it can be approved is one that `loadsMore`, and calls `useBodyLoaded`.
 */
const BODIES: ReadonlyMap<
  string,
  React.ComponentType<ApprovalBodyProps>
> = new Map([
  ["confirm.field", ConfirmFieldBody],
  ["email.sort", SortApprovalBody],
])

/** Exactly what will happen, from the signed payload. An unknown kind shows its raw fields. */
export function ApprovalBody(props: ApprovalBodyProps) {
  return React.createElement(BODIES.get(props.intent.kind) ?? FieldsBody, props)
}
