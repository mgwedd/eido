import type { DatabaseSync } from "node:sqlite"
import { fact, messagesScope } from "@eido/schemas"
import type {
  CheckCode,
  Fact,
  GateMessagesSetup,
  InferenceVendor,
} from "@eido/schemas"
import { accessState } from "../access/layers"
import { getConnectorState } from "../connectors"
import { ControlStateError } from "../control-checkpoint"
import { approvedFileRoots } from "../files/file-roots"
import { endedRoutes } from "../inference/ended"
import { outsideModel } from "../inference/models"
import { vendorKeyEntry } from "../inference/vendor-key"
import { approvedMessagesAllowlist } from "../messages/allowlist"
import { MESSAGES_CONNECTOR } from "../messages/destinations"
import { needsList } from "../messages/scope"
import { sendingState } from "../messages/sending-check"
import { managerOf, passTokenKey } from "../pass/reader"
import type { PassCommandStates } from "../pass/routes"
import { passSettings } from "../pass/settings"
import { linkFor, storedLinks } from "../proton-drive/links"
import type { DriveFailure } from "../proton-drive/reader"
import { driveSettings } from "../proton-drive/settings"
import type { Vault } from "../vault/vault"
import { readsSomething } from "./access"
import { dayOf } from "./safety"
import type { AssistantLinkState, DriveSeen, Seen, VendorAnswer } from "./seen"
import type { Stored } from "./stored"

// Facts about what the owner picked and signed: folders, conversations, Proton Drive links, keys in
// a password manager, questions for AI companies, and the link to Claude. Counts and company names only:
// never a folder, a file, a conversation or an address.

/**
 * A signed value, or `unsigned` when the stored one does not match its signature. While the whole
 * checkpoint is denied nothing can be said about one value, and `vault.checkpoint` says why.
 */
function signed<T>(read: () => T): { value: T } | "unsigned" {
  try {
    return { value: read() }
  } catch (error) {
    if (error instanceof ControlStateError) throw error
    return "unsigned"
  }
}

export function folderFacts(
  db: DatabaseSync,
  seen: Pick<Seen, "folders">,
  helper: boolean
): Fact[] {
  const roots = approvedFileRoots(db)?.roots
  if (roots === undefined) {
    const kept = db.prepare("SELECT 1 FROM approved_file_roots").get()
    return kept === undefined
      ? [fact("files.folders", "none"), fact("files.connection", "off")]
      : [fact("files.folders", "unsigned")]
  }
  if (roots.length === 0 || !helper)
    return [
      roots.length === 0
        ? fact("files.folders", "none")
        : fact("files.folders", "some", String(roots.length)),
      fact("files.connection", "off"),
    ]
  const last = new Set(roots.flatMap(({ id }) => seen.folders.get(id) ?? []))
  return [
    last.has("moved")
      ? fact("files.folders", "moved")
      : fact("files.folders", "some", String(roots.length)),
    fact(
      "files.connection",
      last.has("refused")
        ? "refused"
        : last.has("no_answer")
          ? "retrying"
          : "healthy"
    ),
  ]
}

export function conversationFacts(
  db: DatabaseSync,
  /** Whether the Messages reader answers: only then is an empty list worth a word. */
  works: boolean
): Fact[] {
  const choice = signed(() => approvedMessagesAllowlist(db))
  if (choice === "unsigned") return [fact("messages.conversations", "unsigned")]
  // How many the rule opens is known to the reader alone, and nobody is asked here.
  if (needsList(choice.value))
    return [fact("messages.conversations", "everyone")]
  const open = messagesScope(choice.value, []).size
  return [
    open > 0
      ? fact("messages.conversations", "some", String(open))
      : fact("messages.conversations", works ? "none" : "off"),
  ]
}

const SENDING = {
  ready: "ready",
  not_checked: "not-checked",
  not_allowed: "not-allowed",
  no_account: "no-account",
  failed: "failed",
} as const satisfies Record<
  GateMessagesSetup["sending"],
  CheckCode<"messages.sending">
>

/**
 * What is known about sending a text, from the last check or the last real one. `checks` is false
 * where this gate cannot check it, and then nobody is told that they have not.
 */
export function sendingFacts(db: DatabaseSync, checks: boolean): Fact[] {
  if (getConnectorState(db, MESSAGES_CONNECTOR)?.enabled !== true) return []
  const { sending } = sendingState(db)
  return sending === "not_checked" && !checks
    ? []
    : [fact("messages.sending", SENDING[sending])]
}

/** What each way a folder's last read ended means; a lost link is the folder's own check. */
const DRIVE_LINKS: Readonly<
  Record<DriveFailure | "ok", CheckCode<"proton-drive.links"> | undefined>
> = {
  ok: "open",
  bad_link: "refused",
  link_refused: "refused",
  not_view_only: "can-edit",
  not_a_folder: "not-a-folder",
  too_many_requests: "stopped",
  not_a_read: "stopped",
  reader_failed: "stopped",
  rate_limited: "slowed",
  unreachable: "not-answering",
  timeout: "not-answering",
  not_listed: "partly",
  too_large: "partly",
  unreadable: "partly",
  no_link: undefined,
}
/** The worst first: with several folders one word speaks for all. */
const DRIVE_ORDER = [
  "refused",
  "can-edit",
  "not-a-folder",
  "stopped",
  "slowed",
  "not-answering",
  "partly",
  "open",
] as const satisfies readonly CheckCode<"proton-drive.links">[]

function driveLink(
  last: DriveSeen
): CheckCode<"proton-drive.links"> | undefined {
  const code = DRIVE_LINKS[last.outcome]
  if (code === "open" && last.partly) return "partly"
  // The reader stopping once is no more than a try that failed.
  return code === "stopped" && last.times < 2 ? "not-answering" : code
}

export async function driveFacts(
  db: DatabaseSync,
  vault: Vault | undefined,
  seen: Pick<Seen, "drive">
): Promise<Fact[]> {
  const settings = signed(() => driveSettings.approved(db).folders)
  if (settings === "unsigned") return [fact("proton-drive.folders", "unsigned")]
  const folders = settings.value
  if (folders.length === 0) return [fact("proton-drive.folders", "none")]
  // A vault that cannot be read says nothing about the links in it.
  const links =
    vault === undefined ? {} : await storedLinks(vault).catch(() => undefined)
  const codes = new Set(
    folders.flatMap(({ id }) => {
      const last = seen.drive.get(id)
      return last === undefined ? [] : (driveLink(last) ?? [])
    })
  )
  const worst = DRIVE_ORDER.find((code) => codes.has(code))
  return [
    links !== undefined && folders.some((folder) => !linkFor(folder, links))
      ? fact("proton-drive.folders", "no-link")
      : fact("proton-drive.folders", "some", String(folders.length)),
    ...(worst === undefined ? [] : [fact("proton-drive.links", worst)]),
  ]
}

const COMPANIES: Readonly<Record<InferenceVendor, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google",
  lumo: "Proton's Lumo",
}
const VENDORS = Object.keys(COMPANIES).filter((name): name is InferenceVendor =>
  Object.hasOwn(COMPANIES, name)
)

/** The party of an ended route as the owner knows it: a company, or Apple's model on this Mac. */
const partyName = (party: string): string =>
  VENDORS.flatMap((vendor) => (vendor === party ? COMPANIES[vendor] : []))[0] ??
  "Apple's model"

const listed = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`

const DAY_MS = 24 * 60 * 60_000
/** A token this close to its end is worth replacing; the page warns at the same time. */
const TOKEN_WARNING_DAYS = 14

function tokenFact(expiresOn: string | undefined, now: number): Fact {
  if (expiresOn === undefined) return fact("password-managers.token", "set")
  const today = Date.parse(new Date(now).toISOString().slice(0, 10))
  const days = Math.round((Date.parse(expiresOn) - today) / DAY_MS)
  return days > TOKEN_WARNING_DAYS
    ? fact("password-managers.token", "set")
    : fact(
        "password-managers.token",
        days < 0 ? "expired" : "expiring",
        dayOf(`${expiresOn}T00:00:00`)
      )
}

type LastRead = {
  vendor: InferenceVendor
  answer: ReturnType<Seen["pass"]["get"]>
}

/** How the last reads went. Nothing for a read that never started: the command or the token says why. */
function keyFacts(last: readonly LastRead[]): Fact[] {
  const ended = (...answers: readonly LastRead["answer"][]) =>
    last.find(({ answer }) => answers.includes(answer))
  if (ended("sign_in_failed") !== undefined)
    return [fact("password-managers.keys", "sign-in-refused")]
  const unreadable = ended("not_readable", "not_a_key")
  if (unreadable !== undefined)
    return [
      fact(
        "password-managers.keys",
        "not-readable",
        COMPANIES[unreadable.vendor]
      ),
    ]
  if (ended("timeout") !== undefined)
    return [fact("password-managers.keys", "not-answering")]
  if (ended("no_token", "cli_unavailable") !== undefined) return []
  return [
    fact(
      "password-managers.keys",
      ended("ok") === undefined ? "picked" : "readable"
    ),
  ]
}

/**
 * The one password manager eido reads AI keys from. It never reads a key to answer: a manager can
 * limit how often it is asked, so what is said of the keys is how their last use went.
 */
export async function passFacts(input: {
  db: DatabaseSync
  commands: PassCommandStates
  stored: Pick<Stored, "has">
  seen: Pick<Seen, "pass">
  now: number
}): Promise<Fact[]> {
  const { db, commands, stored, seen, now } = input
  const settings = signed(() => passSettings.approved(db))
  if (settings === "unsigned")
    return [fact("password-managers.token", "not-verified")]
  const { keys, tokenExpiresOn } = settings.value
  const manager = managerOf(settings.value)
  // Undefined while the vault cannot be read, which is no sign that a token is missing.
  const held = await stored.has(passTokenKey(manager))
  const used = keys.length > 0 || held === true
  const otherReady = Object.values(commands).includes("ready")
  const command =
    commands[manager] ?? (used ? "missing" : otherReady ? "ready" : "off")
  const facts: Fact[] = [fact("password-managers.command", command)]
  if (held === true) facts.push(tokenFact(tokenExpiresOn, now))
  if (held === false)
    facts.push(
      fact("password-managers.token", keys.length > 0 ? "missing" : "off")
    )
  if (keys.length > 0)
    return [
      ...facts,
      ...keyFacts(
        keys.map(({ vendor }) => ({ vendor, answer: seen.pass.get(vendor) }))
      ),
    ]
  if (held !== undefined)
    facts.push(fact("password-managers.keys", held ? "none-picked" : "off"))
  return facts
}

/** The companies eido can ask with the owner's key, and what the rules let each one read. */
export async function companyFacts(
  db: DatabaseSync,
  stored: Pick<Stored, "has">,
  seen: Pick<Seen, "vendors" | "headroom">,
  headroom: boolean
): Promise<Fact[]> {
  const rules = accessState(db)
  const picked = signed(() =>
    passSettings.approved(db).keys.map(({ vendor }) => vendor)
  )
  const inManager: readonly InferenceVendor[] =
    picked === "unsigned" ? [] : picked.value
  const companies = await Promise.all(
    VENDORS.map(async (vendor) => ({
      name: COMPANIES[vendor],
      // Rules that could not be checked let nothing leave the Mac.
      open: rules.verified && readsSomething(rules, vendor),
      // Undefined while the vault cannot be read, which is no sign that a key is missing.
      key:
        inManager.includes(vendor) ||
        (await stored.has(vendorKeyEntry(vendor))),
      model: outsideModel(db, vendor) !== undefined,
      last: seen.vendors.get(vendor),
    }))
  )
  const usable = companies.filter(({ open, key }) => open || key === true)
  return [
    // `access.defaults` says it when the rules cannot be checked.
    ...(rules.verified ? [rulesFact(companies, db)] : []),
    keyFact(companies, usable),
    modelFact(usable),
    fact(
      "ai-companies.headroom",
      !headroom ? "off" : seen.headroom === false ? "not-answering" : "on"
    ),
  ]
}

type Company = {
  name: string
  open: boolean
  key: boolean | undefined
  model: boolean
  last: VendorAnswer | undefined
}

/** An older list that ended is told until a rule opens something again, or the owner puts it away. */
function rulesFact(all: readonly Company[], db: DatabaseSync): Fact {
  if (all.some(({ open }) => open)) return fact("ai-companies.rules", "signed")
  const ended = [...new Set(endedRoutes(db).flatMap(({ to }) => to))]
  return ended.length === 0
    ? fact("ai-companies.rules", "off")
    : fact("ai-companies.rules", "ended", listed(ended.map(partyName)))
}

function keyFact(all: readonly Company[], usable: readonly Company[]): Fact {
  const missing = all.find(({ open, key }) => open && key === false)
  if (missing !== undefined)
    return fact("ai-companies.keys", "missing", missing.name)
  for (const [answer, code] of [
    ["key_refused", "refused"],
    ["no_credit", "no-credit"],
    ["failed", "not-answering"],
  ] as const) {
    const company = usable.find(({ last }) => last === answer)
    if (company !== undefined)
      return fact("ai-companies.keys", code, company.name)
  }
  return fact("ai-companies.keys", usable.length > 0 ? "working" : "none")
}

function modelFact(usable: readonly Company[]): Fact {
  const missing = usable.find(({ open, model }) => open && !model)
  if (missing !== undefined)
    return fact("ai-companies.model", "missing", missing.name)
  const gone = usable.find(({ last }) => last === "no_such_model")
  if (gone !== undefined) return fact("ai-companies.model", "gone", gone.name)
  if (usable.length === 0) return fact("ai-companies.model", "none")
  return fact(
    "ai-companies.model",
    usable.some(({ model }) => model) ? "picked" : "not-picked"
  )
}

const LINKS: Readonly<
  Record<AssistantLinkState, CheckCode<"claude.link"> | undefined>
> = {
  // Not tried yet, which is over in a moment.
  starting: undefined,
  connected: "connected",
  no_token: "no-token",
  token_unreadable: "unreadable",
  token_refused: "refused",
  relay_unreachable: "not-answering",
}

/** `setUp`: whether the Mac's settings name a relay at all. */
export function claudeFacts(
  seen: Pick<Seen, "assistant">,
  setUp: boolean
): Fact[] {
  if (!setUp) return [fact("claude.link", "off")]
  const status = seen.assistant?.()
  const link = status === undefined ? undefined : LINKS[status.state]
  return [
    ...(link === undefined ? [] : [fact("claude.link", link)]),
    ...(status === undefined
      ? []
      : [
          status.lastCallAt === undefined
            ? fact("claude.last-call", "never")
            : fact("claude.last-call", "called", dayOf(status.lastCallAt)),
        ]),
  ]
}
