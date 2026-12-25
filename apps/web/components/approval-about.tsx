"use client"

import * as React from "react"
import { Info } from "lucide-react"

import type { GateApprovalAbout, GatePrepareApproval } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Fact, Facts, PayloadFields } from "@/components/approval-parts"
import { Exact } from "@/components/exact"
import { OutcomeLine } from "@/components/trace-lines"
import { aboutOf, heldBecause } from "@/lib/approval/about"
import { eventFields, momentText } from "@/lib/queue/card"

type Event = NonNullable<GateApprovalAbout["event"]>

/** One address a line, whatever its letters. */
function People({ people }: { people: readonly string[] }) {
  return (
    <ul>
      {people.map((address) => (
        <li key={address} className="break-words">
          <Exact>{address}</Exact>
        </li>
      ))}
    </ul>
  )
}

/** A new event's title as its guests get it, a cancelled event, or a changed one whole. */
function EventAbout({ event }: { event: Event }) {
  const { now, sent, joins, leaves } = event
  if (sent === undefined)
    return now === undefined ? null : (
      <PayloadFields fields={eventFields(now)} />
    )
  if (now === undefined)
    return (
      <Facts>
        <Fact label="Guests see">{sent.title}</Fact>
      </Facts>
    )
  const when = eventFields(now).find(({ label }) => label === "When")?.value
  return (
    <>
      <Facts>
        <Fact label="Now">
          {when === undefined ? now.title : `${now.title}, ${when}`}
        </Fact>
        {joins === undefined ? null : (
          <Fact label="New guests">
            <People people={joins} />
          </Fact>
        )}
        {leaves === undefined ? null : (
          <Fact label="Taken off">
            <People people={leaves} />
          </Fact>
        )}
      </Facts>
      <p className="text-sm text-muted-foreground">
        {sent.guests.length === 0
          ? "The event after this change"
          : "What each guest is sent"}
      </p>
      <PayloadFields fields={eventFields(sent)} />
    </>
  )
}

function EmailsAbout({
  emails,
}: {
  emails: NonNullable<GateApprovalAbout["emails"]>
}) {
  return (
    <ul className="flex flex-col gap-2">
      {emails.map(({ id, subject, from, date }) => (
        <li key={id} className="flex min-w-0 flex-col break-words">
          <span className="font-medium">
            <Exact>{subject || "No subject"}</Exact>
          </span>
          <span className="text-sm text-muted-foreground">
            {from === undefined ? "Unknown sender" : <Exact>{from}</Exact>}
            {date === undefined ? null : `, ${momentText(date)}`}
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * What the payload names only by id, as eido has it now: the event and what its guests are sent,
 * the emails, the reminder. It says that it is not part of what is signed.
 */
export function ApprovalAbout({
  prepared,
}: {
  prepared: Pick<GatePrepareApproval, "about">
}) {
  const about = aboutOf(prepared)
  if (about === undefined) return null
  const { event, emails, reminder } = about
  if (event === undefined && emails === undefined && reminder === undefined)
    return null
  return (
    <section
      aria-label="What eido has now"
      data-slot="approval-about"
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-dashed px-3.5 py-3"
    >
      <p className="text-sm text-muted-foreground">
        As eido has it now, not part of what you sign
      </p>
      {event === undefined ? null : <EventAbout event={event} />}
      {emails === undefined ? null : <EmailsAbout emails={emails} />}
      {reminder === undefined ? null : (
        <Facts>
          <Fact label="Reminder">{reminder.title || "No title"}</Fact>
          {reminder.list === "" ? null : (
            <Fact label="List">{reminder.list}</Fact>
          )}
          {reminder.due === undefined ? null : (
            <Fact label="Due">{momentText(reminder.due)}</Fact>
          )}
        </Facts>
      )}
    </section>
  )
}

/** The gate's own sentences, right above the button: warnings first, then why it may not be pressed. */
export function ApprovalNotes({
  prepared,
  onRetry,
}: {
  prepared: Pick<GatePrepareApproval, "kind" | "about">
  /** Reads it again. Absent where something else on screen does. */
  onRetry?: () => void
}) {
  const about = aboutOf(prepared)
  const held = heldBecause(prepared)
  const missing = held ?? about?.missing?.text
  const notes = [...(about?.notes ?? [])].sort(
    (a, b) => Number(b.warns) - Number(a.warns)
  )
  if (notes.length === 0 && missing === undefined) return null
  return (
    <div data-slot="approval-notes" className="flex flex-col gap-1.5">
      {notes.map(({ text, warns }) =>
        warns ? (
          <OutcomeLine key={text} role="alert">
            <Exact>{text}</Exact>
          </OutcomeLine>
        ) : (
          <OutcomeLine key={text} role="status" icon={<Info />}>
            <Exact>{text}</Exact>
          </OutcomeLine>
        )
      )}
      {missing === undefined ? null : (
        <OutcomeLine role="alert">
          <Exact>{missing}</Exact>
          {held === undefined ? "" : " Approve stays off."}
        </OutcomeLine>
      )}
      {held === undefined || onRetry === undefined ? null : (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-start"
          onClick={onRetry}
        >
          Try again
        </Button>
      )}
    </div>
  )
}
