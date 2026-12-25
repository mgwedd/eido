import type { AppleClient } from "@eido/gate"
import { normalizeMaterial } from "../../inference/fence"
import type { AppleCalendarSelection } from "../apple-calendar/config"

/** A calendar or reminder list an Apple create intent may name. */
export interface AppleTarget {
  id: string
  title: string
}

/** The Apple calendars and reminder lists core may offer as the home of a new event or reminder. */
export interface AppleTargets {
  calendars: AppleTarget[]
  reminderLists: AppleTarget[]
}

/** The two apps the Helper reads. */
export type AppleApp = "calendar" | "reminders"

/** At most this many of each are offered, so the block stays small. */
export const MAX_APPLE_TARGETS = 20
/** A title is cut at this many characters. */
export const MAX_APPLE_TARGET_TITLE_CHARS = 80
/** The longest calendar or list id the Apple intents carry (`calendarId`, `listId`). */
const MAX_TARGET_ID_CHARS = 1024

export interface AppleTargetsRequest {
  client: Pick<AppleClient, "listCalendars" | "listReminderLists">
  /** The calendars the owner exposed (`EIDO_APPLE_CALENDARS`); absent offers every writable one. */
  selection?: AppleCalendarSelection
  /** Which lists to read: a request that wants no reminder list does not wait on EventKit for one. */
  want: { calendars: boolean; reminderLists: boolean }
}

function offered(
  list: { id: string; title: string; writable: boolean }[],
  allowed: (id: string) => boolean
): AppleTarget[] {
  return list
    .filter(
      (c) =>
        c.writable &&
        c.id.length <= MAX_TARGET_ID_CHARS &&
        // An id that would not reach the model unchanged could never be copied back, and a line
        // break in one would split its line of the block.
        normalizeMaterial(c.id) === c.id &&
        !/\p{Cc}/u.test(c.id) &&
        allowed(c.id)
    )
    .slice(0, MAX_APPLE_TARGETS)
    .map((c) => ({
      id: c.id,
      title: c.title
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_APPLE_TARGET_TITLE_CHARS),
    }))
}

/**
 * The writable Apple calendars and reminder lists the Helper lists, over the gate's read socket.
 * Calendars are limited to the selection the owner configured. A list the Helper cannot be asked
 * for (it is down, or EventKit access is not granted) comes back empty, so the create kind that
 * needs it is not offered rather than the whole request failing, and `unread` names its app.
 */
export async function loadAppleTargets(
  request: AppleTargetsRequest
): Promise<AppleTargets & { unread: AppleApp[] }> {
  const { client, selection, want } = request
  const selected = new Set(selection?.kind === "ids" ? selection.ids : [])
  const unread: AppleApp[] = []
  const read = async (
    app: AppleApp,
    wanted: boolean,
    list: () => ReturnType<AppleClient["listCalendars"]>,
    allowed: (id: string) => boolean
  ): Promise<AppleTarget[]> => {
    if (!wanted) return []
    try {
      return offered((await list()).calendars, allowed)
    } catch {
      unread.push(app)
      return []
    }
  }
  const [calendars, reminderLists] = await Promise.all([
    read(
      "calendar",
      want.calendars,
      () => client.listCalendars(),
      (id) => selection?.kind !== "ids" || selected.has(id)
    ),
    read(
      "reminders",
      want.reminderLists,
      () => client.listReminderLists(),
      () => true
    ),
  ])
  return { calendars, reminderLists, unread }
}
