import {
  validatePasswordNotice,
  validatePasswordTidyResponse,
  type PasswordNotice,
  type PasswordTidyAct,
  type PasswordTidyResponse,
} from "@eido/schemas"
import { formatDocumentDate, formatSourceLabel } from "@/lib/documents"
import { call, type Answer } from "@/lib/replies/core"

// Moving a written-down password into a password manager (ADR 0023). The owner's manager makes the
// new password and keeps it; eido never makes, asks for or shows one.

const PASSWORDS_PATH = "/password-notice"

export type PasswordItem = PasswordNotice["items"][number]

/** One item a password was found in; its `count` is 0 once it was put away. */
export const loadPasswordItem = (
  id: string,
  signal: AbortSignal
): Promise<Answer<PasswordNotice>> =>
  call(
    `${PASSWORDS_PATH}?${new URLSearchParams({ id }).toString()}`,
    validatePasswordNotice,
    { signal }
  )

/** Puts one item away, so it is not raised again. */
export const putPasswordAway = (id: string): Promise<Answer<PasswordNotice>> =>
  call(PASSWORDS_PATH, validatePasswordNotice, {
    method: "POST",
    body: { answer: "seen", documentId: id },
  })

/** Proposes to archive or trash the message. Nothing moves until the owner approves it. */
export const proposeTidy = (
  id: string,
  act: PasswordTidyAct
): Promise<Answer<PasswordTidyResponse>> =>
  call(`${PASSWORDS_PATH}/tidy`, validatePasswordTidyResponse, {
    method: "POST",
    body: { documentId: id, act },
  })

type OpenManager = {
  name: string
  /** Its own sign-in page. One without a page is opened as `how` says. */
  href?: string
  how?: string
}

/** The password managers the card can open, by name. eido favors none. */
export const MANAGERS = {
  onepassword: {
    name: "1Password",
    href: "https://start.1password.com/signin",
  },
  apple: {
    name: "Apple Passwords (Safari)",
    how: "Open the Passwords app on your Mac or iPhone.",
  },
  bitwarden: { name: "Bitwarden", href: "https://vault.bitwarden.com/" },
  brave: {
    name: "Brave",
    how: "In Brave, open Settings and look for passwords.",
  },
  chrome: {
    name: "Chrome (Google Password Manager)",
    href: "https://passwords.google.com/",
  },
  firefox: {
    name: "Firefox",
    how: "In Firefox, open the menu, then Passwords.",
  },
  proton: { name: "Proton Pass", href: "https://pass.proton.me/" },
  other: { name: "Another one", how: "Open it as you usually do." },
} as const satisfies Readonly<Record<string, OpenManager>>

export type ManagerId = keyof typeof MANAGERS

export const MANAGER_IDS = Object.keys(MANAGERS) as ManagerId[]

export const managerToOpen = (id: ManagerId): OpenManager => MANAGERS[id]

const CHOSEN_KEY = "eido-opens-manager"

export const asManager = (value: string | null): ManagerId | null =>
  MANAGER_IDS.find((id) => id === value) ?? null

/** The manager picked last on this device. */
export function readChosenManager(): ManagerId | null {
  try {
    return asManager(window.localStorage.getItem(CHOSEN_KEY))
  } catch {
    return null
  }
}

export function chooseManager(id: ManagerId): void {
  try {
    window.localStorage.setItem(CHOSEN_KEY, id)
  } catch {
    // Storage disabled: it is asked again next time
  }
}

export function clearChosenManager(): void {
  try {
    window.localStorage.removeItem(CHOSEN_KEY)
  } catch {
    // Storage disabled: nothing was kept
  }
}

type SourceWords = {
  /** What the item is, after "the". */
  what: string
  /** What to do with it where eido cannot. */
  cleanUp: string
  /** What eido leaves behind when it moves the item. */
  stays?: string
}

const MAIL: SourceWords = {
  what: "email",
  cleanUp: "delete it in your mail app.",
}

const SOURCES: Readonly<Record<string, SourceWords>> = {
  gmail: MAIL,
  // Bridge moves the first copy it finds.
  proton: {
    ...MAIL,
    stays: "A copy in another folder, such as Sent, stays there.",
  },
  messages: { what: "text", cleanUp: "delete it in Messages." },
  files: { what: "file", cleanUp: "edit or delete it yourself." },
  things: { what: "to-do", cleanUp: "edit its notes in Things." },
}

export const sourceWords = (source: string): SourceWords =>
  SOURCES[source] ?? { what: "item", cleanUp: "take it out there." }

/** An item by its title, or by where it is and its day: a conversation has no title of its own. */
export const itemTitle = ({
  title = "",
  source,
  occurredAt,
}: PasswordItem): string =>
  title !== ""
    ? title
    : [
        formatSourceLabel(source),
        ...(occurredAt === undefined ? [] : [formatDocumentDate(occurredAt)]),
      ].join(" · ")
