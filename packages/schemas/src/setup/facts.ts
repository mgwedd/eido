import type { FEATURES } from "./features/index"
import type { Fact } from "./model"

type Checks = (typeof FEATURES)[number]["checks"][number]
export type CheckId = Checks["id"]
/** The answers check `Id` has words for. */
export type CheckCode<Id extends CheckId> = keyof Extract<
  Checks,
  { id: Id }
>["codes"] &
  string

/** A fact, checked by the compiler against the feature's own words. */
export const fact = <const Id extends CheckId>(
  check: Id,
  code: CheckCode<Id>,
  detail?: string
): Fact => ({ check, code, ...(detail === undefined ? {} : { detail }) })

/**
 * Which part of eido answers each check: the supervisor and the terminal doctor (`mac`), the gate or
 * core. A check that is not here does not compile, and the gate takes from core only core's own.
 */
export const CHECK_SOURCE = {
  "access.defaults": "gate",
  "activity.chain": "gate",
  "ai-companies.headroom": "gate",
  "ai-companies.keys": "gate",
  "ai-companies.model": "gate",
  "ai-companies.rules": "gate",
  "alerts.delivery": "gate",
  "alerts.devices": "gate",
  "alerts.sender": "gate",
  "apple.calendars": "core",
  "apple.connection": "gate",
  "apple.helper": "mac",
  "apple.sync": "core",
  "backup.drive": "mac",
  "backup.last": "mac",
  "backup.setup": "mac",
  "claude.last-call": "gate",
  "claude.link": "gate",
  "claude.relay": "mac",
  "claude.relay-build": "mac",
  "claude.tools": "gate",
  "clean.saved": "gate",
  "stand-ins.list": "gate",
  "routines.list": "gate",
  "files.connection": "gate",
  "files.folders": "gate",
  "files.helper": "mac",
  "files.reading": "core",
  "files.sync": "core",
  "gmail.client": "gate",
  "gmail.connection": "gate",
  "gmail.sign-in": "gate",
  "gmail.sign-in-lasts": "gate",
  "gmail.sync": "core",
  "google-drive.client": "gate",
  "google-drive.connection": "gate",
  "google-drive.sign-in-lasts": "gate",
  "google-drive.sync": "core",
  "inbox.batch": "gate",
  "inbox.mailbox": "gate",
  "inbox.read": "core",
  "iphone.alerts": "gate",
  "iphone.app": "gate",
  "mac.disk": "mac",
  "mac.filevault": "mac",
  "mac.login-agent": "mac",
  "mac.node": "mac",
  "mac.parts": "mac",
  "mac.ports": "mac",
  "mac.processes": "mac",
  "mac.settings": "mac",
  "mac.volume": "mac",
  "messages.connection": "gate",
  "messages.conversations": "gate",
  "messages.names": "mac",
  "messages.reader": "mac",
  "messages.sending": "gate",
  "messages.sync": "core",
  "model.choice": "mac",
  "model.file": "mac",
  "model.server": "mac",
  "model.small": "mac",
  "model.use": "core",
  "passkeys.count": "gate",
  "passkeys.recovery": "gate",
  "password-managers.command": "gate",
  "password-managers.keys": "gate",
  "password-managers.token": "gate",
  "phone-access.address": "mac",
  "phone-access.sign-in": "mac",
  "phone-access.tailscale": "mac",
  "profile.person": "core",
  "proton-calendar.address": "mac",
  "proton-calendar.connection": "gate",
  "proton-drive.folders": "gate",
  "proton-drive.links": "gate",
  "proton-drive.sync": "core",
  "proton-mail.account": "mac",
  "proton-mail.bridge": "mac",
  "proton-mail.connection": "gate",
  "proton-mail.sync": "core",
  "search.index": "core",
  "shortcut.address": "mac",
  "simplefin.accounts": "core",
  "simplefin.connection": "gate",
  "simplefin.setting": "gate",
  "simplefin.sync": "core",
  "things.claude": "gate",
  "things.connection": "gate",
  "things.sync": "core",
  "updates.daily": "mac",
  "updates.install": "mac",
  "updates.last": "mac",
  "updates.version": "mac",
  "vault.checkpoint": "gate",
  "vault.keychain": "mac",
} as const satisfies Record<CheckId, "mac" | "gate" | "core">

export type CheckSource = (typeof CHECK_SOURCE)[CheckId]

/** The part of eido that answers `check`, or undefined for an id this version does not know. */
export const sourceOf = (check: string): CheckSource | undefined =>
  Object.entries(CHECK_SOURCE).find(([id]) => id === check)?.[1]
