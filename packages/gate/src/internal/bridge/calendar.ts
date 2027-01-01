import { createHash } from "node:crypto"
import type {
  CalendarCreateIntent,
  CalendarDeleteIntent,
  CalendarEditIntent,
  GateApprovalAboutEvent,
} from "@eido/schemas"
import { WriteRefusedError } from "../executor"
import type { UpstreamResult } from "../executor"
import { isOneAddress } from "../recipients"
import type { OutgoingMail, ProtonBridge } from "./bridge"
import { BridgeError } from "./errors"

export type CalendarIntent =
  CalendarCreateIntent | CalendarEditIntent | CalendarDeleteIntent

export type TrackedCalendarEvent = {
  sequence: number
  lastMethod: "REQUEST" | "CANCEL"
  event: Record<string, unknown>
}

export interface CalendarTracker {
  get(uid: string): TrackedCalendarEvent | undefined
  set(uid: string, tracked: TrackedCalendarEvent): void
  has(uid: string): boolean
}

export function createMemoryCalendarTracker(): CalendarTracker {
  const store = new Map<string, TrackedCalendarEvent>()
  return {
    get: (uid) => store.get(uid),
    set: (uid, tracked) => {
      store.set(uid, tracked)
    },
    has: (uid) => store.has(uid),
  }
}

export const globalCalendarTracker = createMemoryCalendarTracker()

/** Deterministic UID from create intent args: eido-cal-<uuid>. */
export function deriveEventUid(args: CalendarCreateIntent["args"]): string {
  const seed = JSON.stringify({
    entity: args.entity,
    category: args.category ?? null,
    title: args.title,
    start: args.start,
    end: args.end,
    allDay: args.allDay,
    location: args.location ?? null,
    description: args.description ?? null,
    guests: [...(args.guests ?? [])].sort(),
  })
  const hex = createHash("sha256").update(seed, "utf8").digest("hex")
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  return `eido-cal-${uuid}`
}

export function formatSummary(
  title: string,
  entity: string,
  category?: string
): string {
  const prefix = category ? `[${entity} - ${category}]` : `[${entity}]`
  return `${prefix} ${title}`
}

type EventParts = {
  entity: string
  category?: string
  title: string
  start: string
  end: string
  allDay: boolean
  location?: string
  description?: string
  guests: string[]
}

const textIn = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

/** What a stored event says, with what stands in for a part it lacks. */
function eventParts(event: Record<string, unknown>, now: string): EventParts {
  const category = textIn(event["category"])
  const location = textIn(event["location"])
  const description = textIn(event["description"])
  const guests: unknown = event["guests"]
  return {
    entity: textIn(event["entity"]) ?? "Personal",
    title: textIn(event["title"]) ?? "Event",
    start: textIn(event["start"]) ?? now,
    end: textIn(event["end"]) ?? now,
    allDay: Boolean(event["allDay"]),
    ...(category === undefined ? {} : { category }),
    ...(location === undefined ? {} : { location }),
    ...(description === undefined ? {} : { description }),
    guests: Array.isArray(guests)
      ? guests.filter((guest): guest is string => typeof guest === "string")
      : [],
  }
}

/** The event as an edit leaves it. All of it goes to every guest, changed or not. */
const edited = (
  stored: Record<string, unknown>,
  args: CalendarEditIntent["args"]
): Record<string, unknown> => ({ ...stored, ...args })

/** An event with the title its guests see. */
function asSent(parts: EventParts): GateApprovalAboutEvent {
  const { entity, category, title, ...rest } = parts
  return { title: formatSummary(title, entity, category), ...rest }
}

/**
 * The event before a calendar change and as every guest is sent it, worked out the way
 * `executeCalendarIntent` does. `cancelled` when the last thing its guests got was a cancellation:
 * an edit then invites them again. Undefined when eido does not have the event, and then the change
 * cannot run either.
 */
export function eventBehind(
  intent: CalendarIntent,
  tracker: CalendarTracker,
  now: string
):
  | {
      now?: GateApprovalAboutEvent
      sent?: GateApprovalAboutEvent
      cancelled: boolean
    }
  | undefined {
  if (intent.kind === "calendar.create")
    return { sent: asSent(eventParts(intent.args, now)), cancelled: false }
  const tracked = tracker.get(intent.args.eventUid)
  if (tracked === undefined) return undefined
  const { event: stored, lastMethod } = tracked
  const cancelled = lastMethod === "CANCEL"
  const before = asSent(eventParts(stored, now))
  return intent.kind === "calendar.delete"
    ? { now: before, cancelled }
    : {
        now: before,
        sent: asSent(eventParts(edited(stored, intent.args), now)),
        cancelled,
      }
}

/**
 * Who a calendar mail goes to: the owner, then the guests. The guests of an edit or a cancellation
 * can come from what eido stored, which the payload does not say, so each is checked here to be
 * exactly one bare address, as those of a payload are.
 */
function addressed(
  ownerAddress: string,
  guests: readonly string[]
): { address: string }[] {
  if (!guests.every(isOneAddress)) throw new WriteRefusedError("bad_recipient")
  return [ownerAddress, ...guests].map((address) => ({ address }))
}

function escapeText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n")
}

function formatUtc(isoOrDate: string | Date): string {
  const d = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate
  const pad = (n: number) => String(n).padStart(2, "0")
  return (
    String(d.getUTCFullYear()) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    "T" +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    "Z"
  )
}

/**
 * The date an all-day bound is written with, `days` later, as an iCalendar DATE. The owner approved
 * that date: its offset only says where midnight is, so it never moves the event to another day.
 */
function formatDate(iso: string, days = 0): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10).replaceAll("-", "")
}

/** Folds lines to max 75 octets per RFC 5545 section 3.1. */
export function foldLine(line: string): string {
  const maxBytes = 75
  const buf = Buffer.from(line, "utf8")
  if (buf.length <= maxBytes) return line

  const parts: string[] = []
  let offset = 0
  let isFirst = true

  while (offset < buf.length) {
    const limit = isFirst ? maxBytes : maxBytes - 1
    let sliceLen = Math.min(limit, buf.length - offset)
    // Avoid splitting in the middle of a multi-byte UTF-8 character
    while (
      sliceLen > 0 &&
      offset + sliceLen < buf.length &&
      (buf[offset + sliceLen]! & 0xc0) === 0x80
    ) {
      sliceLen--
    }
    const chunk = buf.subarray(offset, offset + sliceLen).toString("utf8")
    parts.push(isFirst ? chunk : ` ${chunk}`)
    offset += sliceLen
    isFirst = false
  }

  return parts.join("\r\n")
}

export type IcsParams = {
  method: "REQUEST" | "CANCEL"
  uid: string
  sequence: number
  dtstamp?: string
  title: string
  entity: string
  category?: string
  start: string
  end: string
  allDay: boolean
  location?: string
  description?: string
  organizer: { name?: string; address: string }
  attendees: Array<{ name?: string; address: string }>
}

export function buildIcs(params: IcsParams): string {
  const dtstamp = params.dtstamp
    ? formatUtc(params.dtstamp)
    : formatUtc(new Date())
  const summary = formatSummary(params.title, params.entity, params.category)
  const categories = params.category
    ? `${params.entity},${params.category}`
    : params.entity

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "PRODID:-//Eido//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    `METHOD:${params.method}`,
    "BEGIN:VEVENT",
    `UID:${params.uid}`,
    `SEQUENCE:${params.sequence}`,
    `DTSTAMP:${dtstamp}`,
  ]

  if (params.allDay) {
    const startDate = formatDate(params.start)
    // Non-inclusive DTEND for all-day: if same day or before, end date + 1 day
    const endDate = formatDate(params.end, 1)
    lines.push(`DTSTART;VALUE=DATE:${startDate}`)
    lines.push(`DTEND;VALUE=DATE:${endDate}`)
  } else {
    lines.push(`DTSTART:${formatUtc(params.start)}`)
    lines.push(`DTEND:${formatUtc(params.end)}`)
  }

  lines.push(`SUMMARY:${escapeText(summary)}`)
  lines.push(`CATEGORIES:${escapeText(categories)}`)

  if (params.description) {
    lines.push(`DESCRIPTION:${escapeText(params.description)}`)
  }
  if (params.location) {
    lines.push(`LOCATION:${escapeText(params.location)}`)
  }

  const orgCn = params.organizer.name
    ? `;CN=${JSON.stringify(params.organizer.name)}`
    : ""
  lines.push(`ORGANIZER${orgCn}:mailto:${params.organizer.address}`)

  for (const att of params.attendees) {
    const attCn = att.name ? `;CN=${JSON.stringify(att.name)}` : ""
    lines.push(
      `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE${attCn}:mailto:${att.address}`
    )
  }

  lines.push(
    params.method === "CANCEL" ? "STATUS:CANCELLED" : "STATUS:CONFIRMED"
  )
  lines.push("END:VEVENT")
  lines.push("END:VCALENDAR")

  return lines.map(foldLine).join("\r\n") + "\r\n"
}

export type ExecuteCalendarOptions = {
  tracker?: CalendarTracker
  ownerAddress?: string
  now?: () => string
}

function cleanObject<T extends Record<string, unknown>>(obj: T): T {
  const clean: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      clean[k] = v
    }
  }
  return clean as T
}

export async function executeCalendarIntent(
  bridge: ProtonBridge,
  intent: CalendarIntent,
  options: ExecuteCalendarOptions = {}
): Promise<UpstreamResult> {
  const tracker = options.tracker ?? globalCalendarTracker
  const ownerAddress = options.ownerAddress?.trim() ?? ""
  if (ownerAddress === "") {
    throw new BridgeError(
      "bridge_error",
      "no owner address is configured for calendar invitations"
    )
  }
  const now = options.now ? options.now() : new Date().toISOString()

  switch (intent.kind) {
    case "calendar.create": {
      const args = intent.args
      const uid = deriveEventUid(args)
      const sequence = 0
      const summary = formatSummary(args.title, args.entity, args.category)

      const attendees = addressed(ownerAddress, args.guests ?? [])

      const ics = buildIcs({
        method: "REQUEST",
        uid,
        sequence,
        dtstamp: now,
        title: args.title,
        entity: args.entity,
        category: args.category,
        start: args.start,
        end: args.end,
        allDay: args.allDay,
        location: args.location,
        description: args.description,
        organizer: { address: bridge.identity },
        attendees,
      })

      const to = attendees.map((a) => a.address)
      const text = `${summary}\nWhen: ${args.start} - ${args.end}\nLocation: ${args.location ?? "N/A"}\n\n${args.description ?? ""}`

      const mail: OutgoingMail = {
        to,
        subject: summary,
        text,
        icalEvent: {
          filename: "invite.ics",
          method: "REQUEST",
          content: ics,
        },
      }

      const { messageId } = await bridge.send(mail)

      tracker.set(uid, {
        sequence: 0,
        lastMethod: "REQUEST",
        event: cleanObject({
          entity: args.entity,
          category: args.category,
          title: args.title,
          start: args.start,
          end: args.end,
          allDay: args.allDay,
          location: args.location,
          description: args.description,
          guests: args.guests ?? [],
        }),
      })

      return {
        upstreamRef: messageId,
        result: { eventUid: uid, sequence: 0, method: "REQUEST" },
      }
    }

    case "calendar.edit": {
      const args = intent.args
      const uid = args.eventUid
      const prev = tracker.get(uid)
      if (prev === undefined) {
        throw new BridgeError("not_found", `event ${uid} not found`)
      }

      const sequence = prev.sequence + 1
      const merged = edited(prev.event, args)
      const parts = eventParts(merged, now)
      const { entity, category, title, start, end, allDay } = parts
      const { location, description, guests } = parts

      const summary = formatSummary(title, entity, category)
      const attendees = addressed(ownerAddress, guests)

      const ics = buildIcs({
        method: "REQUEST",
        uid,
        sequence,
        dtstamp: now,
        title,
        entity,
        category,
        start,
        end,
        allDay,
        location,
        description,
        organizer: { address: bridge.identity },
        attendees,
      })

      const to = attendees.map((a) => a.address)
      const text = `${summary}\nUpdated event:\nWhen: ${start} - ${end}\nLocation: ${location ?? "N/A"}\n\n${description ?? ""}`

      const mail: OutgoingMail = {
        to,
        subject: summary,
        text,
        icalEvent: {
          filename: "invite.ics",
          method: "REQUEST",
          content: ics,
        },
      }

      const { messageId } = await bridge.send(mail)

      const cleanedMerged = cleanObject(merged)

      tracker.set(uid, {
        sequence,
        lastMethod: "REQUEST",
        event: cleanedMerged,
      })

      return {
        upstreamRef: messageId,
        result: {
          eventUid: uid,
          sequence,
          method: "REQUEST",
          prior: cleanObject(prev.event),
        },
      }
    }

    case "calendar.delete": {
      const args = intent.args
      const uid = args.eventUid
      const prev = tracker.get(uid)
      if (prev === undefined) {
        throw new BridgeError("not_found", `event ${uid} not found`)
      }

      const sequence = prev.sequence + 1
      const { entity, category, title, start, end, allDay, guests } =
        eventParts(prev.event, now)

      const summary = formatSummary(title, entity, category)
      const attendees = addressed(ownerAddress, guests)

      const ics = buildIcs({
        method: "CANCEL",
        uid,
        sequence,
        dtstamp: now,
        title,
        entity,
        category,
        start,
        end,
        allDay,
        organizer: { address: bridge.identity },
        attendees,
      })

      const to = attendees.map((a) => a.address)
      const text = `Cancelled: ${summary}`

      const mail: OutgoingMail = {
        to,
        subject: `Cancelled: ${summary}`,
        text,
        icalEvent: {
          filename: "invite.ics",
          method: "CANCEL",
          content: ics,
        },
      }

      const { messageId } = await bridge.send(mail)

      tracker.set(uid, {
        sequence,
        lastMethod: "CANCEL",
        event: prev.event,
      })

      return {
        upstreamRef: messageId,
        result: {
          eventUid: uid,
          sequence,
          method: "CANCEL",
          prior: cleanObject(prev.event),
        },
      }
    }
  }
}
