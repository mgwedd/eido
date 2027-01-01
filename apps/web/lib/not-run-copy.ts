import { LAPSE_REASONS, isLapseReason } from "@eido/schemas"
import { CLOSED_TEXT, ruleOf } from "@/lib/access/stop"
import { displayName } from "@/lib/connectors"
import {
  canSettle,
  isAltered,
  sendsEmail,
  type NotRun,
  type NotRunItem,
} from "@/lib/exec-outcome"
import { lapsedText } from "@/lib/queue/lapsed"
import { thingHref } from "@/lib/things"

/** What the "Did not run" list says about one write: what happened and the next step. */
export type NotRunCopy = {
  /** How it ended, in a few words. */
  label: string
  text: string
  /** Where the step is done, when the web app has the page for it. */
  link?: { href: string; label: string }
  /** True when the owner can say whether it happened, which settles the row. */
  canSettle: boolean
}

const CONNECTORS = { href: thingHref("connections"), label: "Connections" }
const FOLDERS = { href: thingHref("folders"), label: "Allowed folders" }
const ACCESS = { href: thingHref("access"), label: "Who gets what" }
const CONVERSATIONS = {
  href: thingHref("messages"),
  label: "Allowed conversations",
}

type Reason = { text: string; link?: NotRunCopy["link"] }

/**
 * Every code the gate's executor leaves on an approved write that did not run, in plain words
 * (`packages/gate/src/internal/executor.ts` and the writers it calls). `place` is the app the write
 * goes to, `rule` the access rule about it. A refused write says "retry", since its approval still stands; a failed one is over, so
 * its step is to ask again.
 */
const REASONS: Readonly<
  Record<string, (place: string, rule: NotRunCopy["link"]) => Reason>
> = {
  not_started: () => ({
    text: "Approved, but it never ran. Nothing was sent. Retry to run it now.",
  }),
  closed: (_, rule) => ({ text: CLOSED_TEXT, link: rule ?? ACCESS }),
  asks_now: (_, rule) => ({
    text: "Not done. Your rule now asks you first. Ask for it again, then approve it.",
    link: rule ?? ACCESS,
  }),
  already_again: () => ({
    text: "It was asked for again meanwhile, so this one was not sent.",
  }),
  restored: () => ({
    text: "eido was restored from a backup, so this was stopped. Look at how things are now, then ask for it again.",
  }),
  session_unavailable: () => ({
    text: "Your Mac was signed out, so nothing was sent. Sign in, then retry.",
  }),
  connector_unavailable: (place) => ({
    text: `${place} was off or paused, so nothing was sent. Check it under Connections, then retry.`,
    link: CONNECTORS,
  }),
  connector_misconfigured: (place) => ({
    text: `${place} is not fully set up on your Mac, so nothing was sent. Check it under Connections, then retry.`,
    link: CONNECTORS,
  }),
  unknown_writer: (place) => ({
    text: `eido is not set up to do this with ${place}. Nothing was sent. Check it under Connections, then retry.`,
    link: CONNECTORS,
  }),
  file_helper_unavailable: () => ({
    text: "Changing files is not set up on your Mac. Nothing changed. Check Folders under Connections, then retry.",
    link: CONNECTORS,
  }),
  root_not_allowed: () => ({
    text: "eido may not change that folder. Nothing changed. Allow the folder, then retry.",
    link: FOLDERS,
  }),
  missing_approval: () => ({
    text: "The passkey that approved it no longer counts, so nothing was sent. Ask for it again and approve it with a current passkey.",
  }),
  invalid_restore_source: (place) => ({
    text: `eido could not match this to the message it moved to the trash. Nothing was sent. Restore the message in ${place}.`,
  }),
  hash_mismatch: () => ({
    text: "The stored request no longer matched what you approved, so nothing was sent. Ask for it again.",
  }),
  item_changed: (place) => ({
    text: `The item changed in ${place} after you approved this, so eido left it alone. Ask for the change again.`,
  }),
  old_text_not_kept: (place) => ({
    text: `eido could not save what the to-do says now, so an undo would have lost it. Nothing changed. Change it yourself in ${place}.`,
  }),
  event_changed: () => ({
    text: "The event changed after you approved this, so eido left it alone. Ask for the change again.",
  }),
  automation_denied: (place) => ({
    text: `Your Mac does not let eido use ${place}, so nothing was sent. Allow it under Automation in Privacy & Security on the Mac, then ask again.`,
  }),
  conversation_not_allowed: () => ({
    text: "eido may not write to that conversation. Nothing was sent. Allow the conversation, then ask again.",
    link: CONVERSATIONS,
  }),
  conversation_not_found: () => ({
    text: "The conversation is no longer in Messages, so nothing was sent. Send it yourself in Messages.",
  }),
  conversation_not_direct: () => ({
    text: "eido writes to one person at a time, and this is a group. Nothing was sent. Send it yourself in Messages.",
  }),
  participants_changed: () => ({
    text: "The people in the conversation changed after you approved this, so nothing was sent. Ask for it again.",
  }),
  service_changed: () => ({
    text: "The conversation switched between iMessage and SMS after you approved this, so nothing was sent. Ask for it again.",
  }),
  message_id_shared: (place) => ({
    text: `Several emails in ${place} share the id of this one, so eido could not tell which to move. Nothing changed. Move it in ${place}.`,
  }),
  sender_changed: () => ({
    text: "The account it sends from changed since you approved it, so nothing was sent. Ask for it again.",
  }),
  bad_recipient: () => ({
    text: "One of the people it goes to was not a single email address, so nothing was sent. Ask for it again.",
  }),
  not_as_written: () => ({
    text: "The email would not have read the way you approved it, so nothing was sent. Ask for it again in plainer words.",
  }),
  undelivered: () => ({
    text: "Messages tried to send it and could not deliver it. Try again in Messages.",
  }),
  unknown_script: () => ({
    text: "Eido Helper on your Mac did not know this request, so nothing was sent. Update eido on the Mac, then ask again.",
  }),
  unknown_op: () => ({
    text: "Eido Helper on your Mac did not know this request, so nothing was sent. Update eido on the Mac, then ask again.",
  }),
  invalid_request: (place) => ({
    text: `Your Mac did not accept the request, so nothing was sent. Ask for it again, or do it yourself in ${place}.`,
  }),
  // The call was made and its answer was a refusal, or none that could be read.
  upstream_error: (place) => ({
    text: `${place} did not confirm it. Check there before you ask again.`,
  }),
  file_exists: () => ({
    text: "Something with that name is already there, so nothing changed. Ask again with another name.",
  }),
  file_not_found: () => ({
    text: "The file or its folder is no longer there, so nothing changed. Ask again with where it is now.",
  }),
  file_content_changed: () => ({
    text: "The file changed after you approved this, so eido left it alone. Ask for the change again.",
  }),
  file_root_changed: () => ({
    text: "The allowed folder was moved or replaced, so nothing changed. Allow it again, then ask again.",
    link: FOLDERS,
  }),
  file_root_not_approved: () => ({
    text: "eido may not change that folder. Nothing changed. Allow the folder, then ask again.",
    link: FOLDERS,
  }),
}

/** The refusals that are about what eido may do; with any other it only could not. */
const NOT_ALLOWED: ReadonlySet<string> = new Set([
  "closed",
  "asks_now",
  "root_not_allowed",
  "missing_approval",
])

/** What a code with no words of its own says, by how the write ended. */
const OTHERWISE: Readonly<Record<NotRun, (place: string) => string>> = {
  refused: () =>
    "eido would not run it. Nothing was sent. Retry, or ask for it again.",
  failed: (place) =>
    `It did not go through. Check ${place} before you ask again.`,
  unknown: (place) =>
    `eido can't tell whether this went through. Check ${place}, then say which. eido won't send it again.`,
}

/** The badge, line and link for one listed write. */
export function notRunCopy(
  item: Pick<NotRunItem, "kind" | "party" | "connector" | "outcome"> & {
    code?: string
  }
): NotRunCopy {
  const place = item.kind.startsWith("file.")
    ? "the folder"
    : item.connector === undefined
      ? "the app it was for"
      : displayName(item.connector)
  if (item.outcome === "unknown") {
    // The gate marked this one failed before it could learn more, so it takes no answer.
    const closed = !canSettle(item)
    const email = sendsEmail(item.kind)
    return {
      label: "May not have gone through",
      text: closed
        ? `This may have gone through, but eido could not record it. Check ${email ? `Sent in ${place}` : place}. eido won't send it again.`
        : email
          ? `eido can't tell whether this email was sent. Look in Sent in ${place} before you try again, then say which. eido won't send it again.`
          : OTHERWISE.unknown(place),
      canSettle: !closed,
    }
  }
  if (isLapseReason(item.code))
    return {
      label: "Lapsed before it ran",
      text: lapsedText(LAPSE_REASONS[item.code]),
      canSettle: false,
    }
  const reason =
    item.code !== undefined && Object.hasOwn(REASONS, item.code)
      ? REASONS[item.code]?.(place, ruleOf(item))
      : undefined
  return {
    label: isAltered(item)
      ? "Blocked, it had been altered"
      : item.code === "not_started"
        ? "Approved, but it never ran"
        : item.outcome === "refused"
          ? item.code !== undefined && NOT_ALLOWED.has(item.code)
            ? "Not allowed to run"
            : "Did not run"
          : "Did not go through",
    ...(reason ?? { text: OTHERWISE[item.outcome](place) }),
    canSettle: false,
  }
}
