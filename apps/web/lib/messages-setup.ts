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

/** Has macOS ask, on the Mac, whether Eido may control Messages, and looks for an account. */
export const checkSending = (): Promise<SetupLoad> =>
  post(`${SETUP_URL}/sending`)

export type SetupStepId =
  "reader" | "disk" | "on" | "names" | "people" | "sending"

export type SetupStep = {
  id: SetupStepId
  label: string
  /** The step's state in words. */
  detail: string
  /** `open` still needs something; `left` is an optional step that is not taken. */
  state: "done" | "open" | "left"
}

/** The one thing to do for a step, and the control that does it. */
export type SetupAction = {
  step: SetupStepId
  text: string
  control:
    | { kind: "command"; command: string }
    | { kind: "again" }
    | { kind: "names" }
    | { kind: "choose" }
    | { kind: "sending" }
}

const UNKNOWN = "Not known yet"
const INSTALL = "pnpm install:messages-reader"
const TURN_ON = "pnpm stack:gate connect messages"
/** Where macOS keeps the Contacts permission, for a reader that was refused it. */
export const NAMES_SWITCH =
  "On the Mac, open System Settings › Privacy & Security › Contacts and turn on eido-messages-reader."
export const NAMES_QUESTION =
  "The Mac will ask whether Eido may see the names in Contacts."

const READER: Readonly<Record<GateMessagesSetup["reader"], string>> = {
  ready: "Running",
  no_disk_access: "Running",
  not_installed: "Not installed",
  not_running: "Not running",
  outdated: "Older than Eido",
  unknown_layout: "Does not know this macOS",
  failed: "Not answering",
}

const NAMES: Readonly<Record<GateMessagesSetup["contacts"], string>> = {
  granted: "On",
  denied: "Off",
  not_asked: "Optional",
  unknown: "Optional",
}

const SENDING: Readonly<Record<GateMessagesSetup["sending"], string>> = {
  ready: "On",
  not_checked: "Not checked",
  not_allowed: "Not allowed",
  no_account: "No account",
  failed: "Check did not finish",
}

export const chats = (count: number) =>
  `${count} ${count === 1 ? "chat" : "chats"} open`

/** "iMessage and SMS": what the last check found an account for. */
const sendsOver = (setup: GateMessagesSetup) =>
  setup.sendsOver.length === 0 ? SENDING.ready : setup.sendsOver.join(" and ")

/** Every step in order. The gate's own switch shows only while it is off. */
export function setupSteps(setup: GateMessagesSetup): SetupStep[] {
  const { reader, connector, contacts, sending, open } = setup
  const running = reader === "ready" || reader === "no_disk_access"
  const state = (done: boolean) => (done ? "done" : "open")
  return [
    {
      id: "reader",
      label: "Reader on the Mac",
      detail: READER[reader],
      state: state(running),
    },
    {
      id: "disk",
      label: "Full Disk Access",
      detail:
        reader === "ready"
          ? "On"
          : reader === "no_disk_access"
            ? "Off"
            : UNKNOWN,
      state: state(reader === "ready"),
    },
    ...(connector === "off"
      ? [
          {
            id: "on",
            label: "Messages in Eido",
            detail: "Off",
            state: "open",
          } as const,
        ]
      : []),
    {
      id: "names",
      label: "Names from Contacts",
      detail: NAMES[contacts],
      state: contacts === "granted" ? "done" : "left",
    },
    {
      id: "people",
      label: "Who Eido reads",
      detail: open === null ? UNKNOWN : open === 0 ? "Nobody" : chats(open),
      state: state(open !== null && open > 0),
    },
    {
      id: "sending",
      label: "Sending",
      detail: sending === "ready" ? sendsOver(setup) : SENDING[sending],
      state: state(sending === "ready"),
    },
  ]
}

const READER_FIX: Readonly<
  Record<
    Exclude<GateMessagesSetup["reader"], "ready">,
    Omit<SetupAction, "step">
  >
> = {
  not_installed: {
    text: "Run this on the Mac, in the Eido folder:",
    control: { kind: "command", command: INSTALL },
  },
  not_running: {
    text: "Start it again: run this on the Mac, in the Eido folder.",
    control: { kind: "command", command: INSTALL },
  },
  outdated: {
    text: "Update it: run this on the Mac, in the Eido folder.",
    control: { kind: "command", command: INSTALL },
  },
  no_disk_access: {
    text: "On the Mac, open System Settings › Privacy & Security › Full Disk Access and turn on eido-messages-reader.",
    control: { kind: "again" },
  },
  unknown_layout: {
    text: "macOS changed how Messages keeps texts. Eido reads them again after an Eido update.",
    control: { kind: "again" },
  },
  failed: {
    text: "The reader did not give a usable answer.",
    control: { kind: "again" },
  },
}

const SENDING_FIX: Readonly<
  Record<Exclude<GateMessagesSetup["sending"], "ready">, string>
> = {
  not_checked:
    "The Mac will ask to let Eido control Messages. Nothing is sent.",
  not_allowed:
    "On the Mac, open System Settings › Privacy & Security › Automation and turn on Messages under “node”, the program that runs Eido.",
  no_account:
    "On the Mac, open Messages and sign in under Settings › iMessage.",
  failed: "Look for a question on the Mac's screen, then check again.",
}

/**
 * The first thing that is missing, or undefined when texts work. Names are asked for on the way
 * to choosing people, since they make that easier, but never stand in the way of the rest.
 */
export function nextAction(
  setup: GateMessagesSetup,
  namesSkipped: boolean
): SetupAction | undefined {
  const { reader, connector, contacts, sending, open } = setup
  if (reader !== "ready")
    return {
      step: reader === "no_disk_access" ? "disk" : "reader",
      ...READER_FIX[reader],
    }
  if (connector === "off")
    return {
      step: "on",
      text: "Turn it on: run this on the Mac, in the Eido folder.",
      control: { kind: "command", command: TURN_ON },
    }
  const chosen = open !== null && open > 0
  if (contacts === "not_asked" && !namesSkipped && !chosen)
    return {
      step: "names",
      text: NAMES_QUESTION,
      control: { kind: "names" },
    }
  if (open === null)
    return {
      step: "people",
      text: "Eido could not read your choice.",
      control: { kind: "again" },
    }
  if (!chosen)
    return {
      step: "people",
      text: "Eido reads no texts until you choose who.",
      control: { kind: "choose" },
    }
  if (sending !== "ready")
    return {
      step: "sending",
      text: SENDING_FIX[sending],
      control: { kind: "sending" },
    }
  return undefined
}

/** "3 chats open · sends over iMessage and SMS": the one line left when nothing is missing. */
export const readyText = (setup: GateMessagesSetup): string =>
  [
    chats(setup.open ?? 0),
    setup.sendsOver.length === 0
      ? "sending on"
      : `sends over ${sendsOver(setup)}`,
  ].join(" · ")
