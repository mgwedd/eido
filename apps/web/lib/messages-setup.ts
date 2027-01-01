// What texts need on the Mac, step by step, and the one thing to do next (GET /messages/setup).
import {
  validateGateMessagesSetup,
  type GateMessagesSetup,
} from "@eido/schemas"
import { tracedFetch } from "@/lib/traced-fetch"

const SETUP_URL = "/api/gate/messages/setup"

/** What reading the setup, or asking the Mac for something, ended in. */
export type SetupLoad =
  | { status: "ready"; setup: GateMessagesSetup }
  | { status: "expired" }
  | { status: "failed" }

async function ask(url: string, init: RequestInit): Promise<SetupLoad> {
  try {
    const response = await tracedFetch(url, { ...init, cache: "no-store" })
    if (response.status === 401) return { status: "expired" }
    if (!response.ok) return { status: "failed" }
    const parsed = validateGateMessagesSetup(await response.json())
    return parsed.ok
      ? { status: "ready", setup: parsed.value }
      : { status: "failed" }
  } catch {
    return { status: "failed" }
  }
}

const post = (url: string) =>
  ask(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })

export const loadMessagesSetup = (signal?: AbortSignal): Promise<SetupLoad> =>
  ask(SETUP_URL, { signal })

/** Has macOS ask, on the Mac, whether the reader may see the names in Contacts. */
export const askForNames = (): Promise<SetupLoad> =>
  post(`${SETUP_URL}/contacts`)

/** Has macOS ask, on the Mac, whether eido may control Messages, and looks for an account. */
export const checkSending = (): Promise<SetupLoad> =>
  post(`${SETUP_URL}/sending`)

export type SetupStepId =
  "reader" | "disk" | "on" | "names" | "people" | "sending"

/** A step the owner came for, such as from a link: it goes before the ones it does not wait on. */
export type BroughtStep = Extract<SetupStepId, "names" | "sending">

/** The first thing that is missing: what it is, how it stands, and the control that settles it. */
export type SetupAction = {
  step: SetupStepId
  label: string
  /** The step's state in words. */
  detail: string
  /** `waits` was never done; `stopped` was refused or broke. */
  mark: "waits" | "stopped"
  text: string
  control:
    | { kind: "command"; command: string }
    /** A step of the guided setup, which says how it is done. It is said nowhere else. */
    | { kind: "guide" }
    | { kind: "again" }
    | { kind: "names" }
    | { kind: "choose" }
    | { kind: "sending" }
}

const INSTALL = "pnpm install:messages-reader"
const TURN_ON = "pnpm stack:gate connect messages"
const FOLDER = "Run this on the Mac, in the eido folder:"
/** Where macOS keeps the Contacts permission, for a reader that was refused it. */
export const NAMES_SWITCH =
  "On the Mac, open System Settings › Privacy & Security › Contacts and turn on eido-messages-reader."
export const NAMES_QUESTION =
  "The Mac will ask whether eido may see the names in Contacts."

const READER = { step: "reader", label: "Messages reader" } as const
const AGAIN = { kind: "again" } as const
const GUIDE = { kind: "guide" } as const

const READER_FIX: Readonly<
  Record<Exclude<GateMessagesSetup["reader"], "ready">, SetupAction>
> = {
  not_installed: {
    ...READER,
    detail: "Not installed",
    mark: "waits",
    text: "eido reads no texts until the reader is on the Mac.",
    control: GUIDE,
  },
  not_running: {
    ...READER,
    detail: "Not running",
    mark: "stopped",
    text: FOLDER,
    control: { kind: "command", command: INSTALL },
  },
  outdated: {
    ...READER,
    detail: "Needs an update",
    mark: "waits",
    text: FOLDER,
    control: { kind: "command", command: INSTALL },
  },
  no_disk_access: {
    step: "disk",
    label: "Full Disk Access",
    detail: "Off",
    mark: "waits",
    text: "eido reads no texts until the reader has Full Disk Access.",
    control: GUIDE,
  },
  unknown_layout: {
    ...READER,
    detail: "Stopped",
    mark: "stopped",
    text: "macOS changed how Messages keeps texts. They are read again after an eido update.",
    control: AGAIN,
  },
  failed: {
    ...READER,
    detail: "Stopped",
    mark: "stopped",
    text: "It did not give a usable answer.",
    control: AGAIN,
  },
}

const SENDING_FIX: Readonly<
  Record<
    Exclude<GateMessagesSetup["sending"], "ready">,
    Pick<SetupAction, "detail" | "mark" | "text">
  >
> = {
  not_checked: {
    detail: "Not checked",
    mark: "waits",
    text: "The Mac will ask to let eido control Messages. Nothing is sent.",
  },
  not_allowed: {
    detail: "Not allowed",
    mark: "stopped",
    text: "On the Mac, open System Settings › Privacy & Security › Automation and turn on Messages under “node”, the program that runs eido.",
  },
  no_account: {
    detail: "No account",
    mark: "stopped",
    text: "On the Mac, open Messages and sign in under Settings › iMessage.",
  },
  failed: {
    detail: "Not finished",
    mark: "stopped",
    text: "Look for a question on the Mac's screen, then check again.",
  },
}

const NAMES = { step: "names", label: "Names from Contacts" } as const
const PEOPLE = { step: "people", label: "Who eido reads" } as const

export const chats = (count: number) =>
  `${count} ${count === 1 ? "chat" : "chats"} open`

function sendingAction({
  sending,
}: GateMessagesSetup): SetupAction | undefined {
  return sending === "ready"
    ? undefined
    : {
        step: "sending",
        label: "Sending",
        ...SENDING_FIX[sending],
        control: { kind: "sending" },
      }
}

function namesAction({ contacts }: GateMessagesSetup): SetupAction | undefined {
  if (contacts === "not_asked")
    return {
      ...NAMES,
      detail: "Optional",
      mark: "waits",
      text: NAMES_QUESTION,
      control: { kind: "names" },
    }
  return contacts === "denied"
    ? {
        ...NAMES,
        detail: "Off",
        mark: "stopped",
        text: NAMES_SWITCH,
        control: AGAIN,
      }
    : undefined
}

/**
 * The first thing that is missing, or undefined when texts work. Names are asked for on the way
 * to choosing people, since they make that easier, but never stand in the way of the rest.
 * `brought` goes first while it is missing; names still wait for the reader, which macOS asks.
 */
export function nextAction(
  setup: GateMessagesSetup,
  namesSkipped: boolean,
  brought?: BroughtStep
): SetupAction | undefined {
  const { reader, connector, contacts, open } = setup
  const sending = sendingAction(setup)
  if (brought === "sending" && sending !== undefined) return sending
  if (reader !== "ready") return READER_FIX[reader]
  const names = namesSkipped ? undefined : namesAction(setup)
  if (brought === "names" && names !== undefined) return names
  if (connector === "off")
    return {
      step: "on",
      label: "Messages in eido",
      detail: "Off",
      mark: "waits",
      text: FOLDER,
      control: { kind: "command", command: TURN_ON },
    }
  const chosen = open !== null && open > 0
  if (contacts === "not_asked" && names !== undefined && !chosen) return names
  if (open === null)
    return {
      ...PEOPLE,
      detail: "Not known",
      mark: "stopped",
      text: "eido could not read your choice.",
      control: AGAIN,
    }
  if (!chosen)
    return {
      ...PEOPLE,
      detail: "Nobody yet",
      mark: "waits",
      text: "eido reads no texts until you choose who.",
      control: { kind: "choose" },
    }
  return sending
}

/** "3 chats open · sends over iMessage and SMS": the one line left when nothing is missing. */
export const readyText = (setup: GateMessagesSetup): string =>
  [
    chats(setup.open ?? 0),
    setup.sendsOver.length === 0
      ? "sending on"
      : `sends over ${setup.sendsOver.join(" and ")}`,
  ].join(" · ")
