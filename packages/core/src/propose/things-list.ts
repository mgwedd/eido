import type { ThingsClient } from "@eido/gate"
import type { Intent } from "@eido/schemas"
import { chooseOption } from "../choice/choose"
import type { ChoiceOption } from "../choice/choose"
import { fence, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import type { InferenceQueue } from "../inference/queue"

// The Things list a proposed to-do goes in (#1266): the Inbox, one of the owner's areas or one of
// their open projects, as Things lists them over the gate's read socket. The choice runs through
// the shared closed-set choice, so the owner's pick wins, the model's suggestion is kept only when
// it names a listed option, and an unsure model asks the owner. The proposal reply never sets a
// project or area itself: whatever it named is replaced by what the choice settled, so an id that
// Things did not list never reaches the gate.

/** The read the choice rests on: core's Things client (the facade's `list_projects` and `list_areas`). */
export type ThingsListReader = Pick<ThingsClient, "listProjects" | "listAreas">

/** A settled Things list: the Inbox, or a project or area id. */
export type ThingsList =
  | { kind: "inbox" }
  | { kind: "project"; id: string }
  | { kind: "area"; id: string }

export const INBOX = "inbox"

/** At most this many lists are offered, the Inbox included (`CoreApiProposalResponse.choice.options`). */
export const MAX_THINGS_LISTS = 50
/** A list name is cut to this many characters in its option label. */
const MAX_NAME_CHARS = 80

const QUESTION =
  "Which of the owner's Things lists should this to-do go in? Pick Inbox unless the owner's request clearly points to one project or area (for example \"for the website project\")."

function label(name: string, suffix = ""): string {
  const cut = name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_CHARS)
  return `${cut === "" ? "Untitled" : cut}${suffix}`
}

const INBOX_LIST: ThingsList = { kind: "inbox" }

/** One list the choice may land on: the option the owner and the model see, and the list it means. */
export interface ThingsListOption {
  option: ChoiceOption
  list: ThingsList
}

const INBOX_OPTION: ThingsListOption = {
  option: { value: INBOX, label: "Inbox" },
  list: INBOX_LIST,
}

/**
 * The lists a to-do may go in: the Inbox first, then the areas, then the open projects, in the order
 * Things gave them. A read that fails offers only the Inbox, so the to-do is proposed as before
 * rather than the whole request failing.
 */
export async function thingsListOptions(
  reader: ThingsListReader
): Promise<ThingsListOption[]> {
  try {
    const [areas, projects] = await Promise.all([
      reader.listAreas(),
      reader.listProjects(),
    ])
    return [
      INBOX_OPTION,
      ...areas.map((area) => ({
        option: {
          value: `area:${area.id}`,
          label: label(area.name, " (area)"),
        },
        list: { kind: "area", id: area.id } as const,
      })),
      ...projects
        .filter((project) => project.status === "open")
        .map((project) => ({
          option: {
            value: `project:${project.id}`,
            label: label(project.name),
          },
          list: { kind: "project", id: project.id } as const,
        })),
    ].slice(0, MAX_THINGS_LISTS)
  } catch {
    return [INBOX_OPTION]
  }
}

/** The titles of the reply's to-dos: what the choice rests on. */
function todoMaterial(intents: readonly Intent[]): PromptPart[] {
  const lines = intents.flatMap((intent) =>
    intent.kind === "things.add_todo" ? [`to-do: ${intent.args.title}`] : []
  )
  return [fence(toMaterial(lines.join("\n"), { source: "assistant" }))]
}

/**
 * The list the reply's new to-dos go in, or the options the owner must pick from. A reply with no
 * `things.add_todo` needs no list. `picked` is the owner's earlier pick: a value outside the
 * current lists, such as an id Things no longer lists, asks again.
 */
export async function thingsListFor(
  request: { text: string; picked?: string },
  reader: ThingsListReader | undefined,
  intents: readonly Intent[],
  queue: InferenceQueue
): Promise<ThingsList | { ask: ChoiceOption[] } | undefined> {
  if (!intents.some((intent) => intent.kind === "things.add_todo"))
    return undefined
  const lists =
    reader === undefined ? [INBOX_OPTION] : await thingsListOptions(reader)
  const outcome = await chooseOption(
    {
      question: QUESTION,
      request: request.text,
      material: todoMaterial(intents),
      options: lists.map((entry) => entry.option),
      ...(request.picked === undefined ? {} : { picked: request.picked }),
    },
    queue
  )
  if (outcome.status === "ask") return { ask: outcome.options }
  // The options always hold the Inbox, and a chosen value is always one of them.
  const chosen =
    outcome.status === "chosen"
      ? lists.find((entry) => entry.option.value === outcome.value)
      : undefined
  return chosen?.list ?? INBOX_LIST
}

/**
 * A `things.add_todo` in the settled list, with any project or area the reply named replaced; any
 * other intent as it is.
 */
export function pinThingsList(
  intent: Intent,
  list: ThingsList | undefined
): Intent {
  if (intent.kind !== "things.add_todo" || list === undefined) return intent
  const args = { ...intent.args }
  delete args.project
  delete args.area
  if (list.kind === "project")
    return { ...intent, args: { ...args, project: list.id } }
  if (list.kind === "area")
    return { ...intent, args: { ...args, area: list.id } }
  return { ...intent, args }
}
