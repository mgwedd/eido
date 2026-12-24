import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiAppleTargets,
  validateCoreApiFileFolders,
} from "@eido/schemas"
import { loadConnectors, mailAccountLabel, sendsMail } from "@/lib/connectors"
import type { EditField } from "@/lib/queue/edit"
import { mailAccountValue, parseMailAccount } from "@/lib/queue/mail-account"

const APPLE_TARGETS_URL = "/api/core/apple/targets"
const FILE_FOLDERS_URL = "/api/core/files/folders"

export type ChoiceOption = { value: string; label: string }

/**
 * What a picker lists, read from core (or, for From, the gate) when the edit form opens. Nothing is stored on the device:
 * a failed read is "error" and carries no options, so the picker offers only the current value.
 */
export type ChoiceLoad =
  | { status: "loading" }
  | { status: "ready"; options: ChoiceOption[]; truncated: boolean }
  | { status: "error" }

/** The label of the file root itself in the Folder picker. */
const TOP_LEVEL_LABEL = "Top level"

async function readJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await tracedFetch(url, { cache: "no-store", signal })
  if (!response.ok) throw new Error(`status ${response.status}`)
  return response.json()
}

const accountOption = (value: string): ChoiceOption => {
  const { connector, from } = parseMailAccount(value)
  return { value, label: mailAccountLabel(connector, from) }
}

/**
 * The accounts eido can send from: each mail connector that is on and whose address is known. One
 * whose newer setup waits for the owner is left out, since it may not be able to send yet.
 */
async function loadMailAccounts(signal: AbortSignal): Promise<ChoiceLoad> {
  const load = await loadConnectors(signal)
  if (load.status !== "ready") return { status: "error" }
  return {
    status: "ready",
    truncated: false,
    options: load.connectors.flatMap((connector) => {
      if (
        !connector.enabled ||
        connector.update !== undefined ||
        !sendsMail(connector.name)
      )
        return []
      const value = mailAccountValue(connector.name, connector.accountEmail)
      return value === undefined ? [] : [accountOption(value)]
    }),
  }
}

/** The options the field's source lists; "error" when they cannot be read or answer badly. */
export async function loadChoices(
  field: Pick<EditField, "source" | "root">,
  signal: AbortSignal
): Promise<ChoiceLoad> {
  try {
    if (field.source === "mailAccounts") return await loadMailAccounts(signal)
    if (field.source === "folders") {
      if (field.root === undefined) return { status: "error" }
      const parsed = validateCoreApiFileFolders(
        await readJson(
          `${FILE_FOLDERS_URL}?root=${encodeURIComponent(field.root)}`,
          signal
        )
      )
      if (!parsed.ok) return { status: "error" }
      return {
        status: "ready",
        truncated: parsed.value.truncated,
        options: [
          { value: "", label: TOP_LEVEL_LABEL },
          ...parsed.value.folders.map((folder) => ({
            value: folder,
            label: folder,
          })),
        ],
      }
    }
    const parsed = validateCoreApiAppleTargets(
      await readJson(APPLE_TARGETS_URL, signal)
    )
    if (!parsed.ok) return { status: "error" }
    const targets =
      field.source === "calendars"
        ? parsed.value.calendars
        : parsed.value.reminderLists
    return {
      status: "ready",
      truncated: false,
      options: targets.map(({ id, title }) => ({ value: id, label: title })),
    }
  } catch {
    return { status: "error" }
  }
}

/** What the picker's own messages call its options: "Loading calendar options". */
export const choiceNoun = (field: Pick<EditField, "source" | "label">) =>
  field.source === "mailAccounts" ? "account" : field.label.toLowerCase()

/**
 * The options to show for a field: the loaded ones, with the intent's current value added when
 * the source does not list it (a calendar that is no longer writable, a folder past the listing
 * limit), so opening the form never silently changes the value.
 */
export function shownOptions(
  field: EditField,
  load: ChoiceLoad
): ChoiceOption[] {
  const options = load.status === "ready" ? load.options : []
  if (options.some((option) => option.value === field.initial)) return options
  if (field.source === "mailAccounts")
    return [accountOption(field.initial), ...options]
  const label =
    field.source === "folders"
      ? field.initial
      : `Current ${field.label.toLowerCase()}`
  return [{ value: field.initial, label }, ...options]
}
