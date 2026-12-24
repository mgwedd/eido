import type { DatabaseSync } from "node:sqlite"
import { fact } from "@eido/schemas"
import type {
  AssistantSurface,
  CheckCode,
  Fact,
  InferenceVendor,
} from "@eido/schemas"
import { assistantAccessView } from "../assistant/access"
import { ControlStateError } from "../control-checkpoint"
import { approvedFileRoots } from "../files/file-roots"
import { approvedInferenceRoutes } from "../inference/assignments"
import { vendorKeyEntry } from "../inference/vendor-key"
import { approvedMessagesAllowlist } from "../messages/allowlist"
import { PASS_TOKEN_KEY } from "../pass/pass-cli"
import { passSettings } from "../pass/settings"
import { linkFor, storedLinks } from "../proton-drive/links"
import type { DriveFailure } from "../proton-drive/reader"
import { driveSettings } from "../proton-drive/settings"
import type { Vault } from "../vault/vault"
import { dayOf } from "./safety"
import type { AssistantLinkState, DriveSeen, Seen } from "./seen"
import type { Stored } from "./stored"

// Facts about what the owner picked and signed: folders, conversations, Proton Drive links, keys in
// Proton Pass, questions for AI companies and what Claude may do. Counts and company names only:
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
  const list = signed(() => approvedMessagesAllowlist(db).conversations.length)
  if (list === "unsigned") return [fact("messages.conversations", "unsigned")]
  return [
    list.value > 0
      ? fact("messages.conversations", "some", String(list.value))
      : fact("messages.conversations", works ? "none" : "off"),
  ]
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

/** This long before its end, a token is worth replacing. */
const TOKEN_WARNING_MS = 14 * 24 * 60 * 60_000

export async function passFacts(input: {
  db: DatabaseSync
  command: CheckCode<"proton-pass.command">
  stored: Pick<Stored, "has">
  seen: Pick<Seen, "pass">
  now: number
}): Promise<Fact[]> {
  const { db, command, stored, seen, now } = input
  const settings = signed(() => passSettings.approved(db))
  const facts: Fact[] = [fact("proton-pass.command", command)]
  if (settings === "unsigned")
    return [...facts, fact("proton-pass.keys", "unsigned")]
  const { keys, tokenExpiresOn } = settings.value
  const last = keys.map(({ vendor }) => ({
    vendor,
    answer: seen.pass.get(vendor),
  }))
  const held = await stored.has(PASS_TOKEN_KEY)
  const end =
    tokenExpiresOn === undefined
      ? undefined
      : Date.parse(`${tokenExpiresOn}T00:00:00`)
  if (held === false)
    facts.push(
      fact("proton-pass.token", keys.length === 0 ? "none" : "missing")
    )
  else if (held === true)
    facts.push(
      last.some(({ answer }) => answer === "sign_in_failed")
        ? fact("proton-pass.token", "refused")
        : end === undefined || end - now > TOKEN_WARNING_MS
          ? fact("proton-pass.token", "set")
          : end <= now
            ? fact("proton-pass.token", "ended")
            : fact("proton-pass.token", "ends-soon", dayOf(end))
    )
  const unreadable = last.find(
    ({ answer }) => answer === "not_readable" || answer === "not_a_key"
  )
  facts.push(
    keys.length === 0
      ? fact("proton-pass.keys", "none")
      : unreadable !== undefined
        ? fact("proton-pass.keys", "not-readable", COMPANIES[unreadable.vendor])
        : fact(
            "proton-pass.keys",
            last.some(({ answer }) => answer === "timeout")
              ? "not-answering"
              : "readable"
          )
  )
  return facts
}

export async function companyFacts(
  db: DatabaseSync,
  stored: Pick<Stored, "has">,
  seen: Pick<Seen, "vendors">
): Promise<Fact[]> {
  const routes = signed(() => approvedInferenceRoutes(db).buckets)
  if (routes === "unsigned") return [fact("ai-companies.rules", "unsigned")]
  const chosen = new Set(
    routes.value.flatMap(({ provider, escalateTo }) =>
      [provider, ...(escalateTo ?? [])].flatMap((step) =>
        typeof step === "string" ? [] : step.vendor
      )
    )
  )
  const fromPass = signed(() =>
    passSettings.approved(db).keys.map(({ vendor }) => vendor)
  )
  const inPass: readonly InferenceVendor[] =
    fromPass === "unsigned" ? [] : fromPass.value
  const held = new Map<InferenceVendor, boolean | undefined>()
  for (const vendor of VENDORS)
    held.set(
      vendor,
      inPass.includes(vendor) || (await stored.has(vendorKeyEntry(vendor)))
    )
  const first = (
    test: (vendor: InferenceVendor) => boolean
  ): string | undefined => {
    const vendor = VENDORS.find(test)
    return vendor === undefined ? undefined : COMPANIES[vendor]
  }
  const usable = (vendor: InferenceVendor) =>
    chosen.has(vendor) || held.get(vendor) === true
  const missing = first((v) => chosen.has(v) && held.get(v) === false)
  const refused = first(
    (v) => usable(v) && seen.vendors.get(v) === "key_refused"
  )
  const broke = first((v) => usable(v) && seen.vendors.get(v) === "no_credit")
  const quiet = first((v) => usable(v) && seen.vendors.get(v) === "failed")
  return [
    fact("ai-companies.rules", chosen.size === 0 ? "off" : "signed"),
    missing !== undefined
      ? fact("ai-companies.keys", "missing", missing)
      : refused !== undefined
        ? fact("ai-companies.keys", "refused", refused)
        : broke !== undefined
          ? fact("ai-companies.keys", "no-credit", broke)
          : quiet !== undefined
            ? fact("ai-companies.keys", "not-answering", quiet)
            : fact(
                "ai-companies.keys",
                VENDORS.some(usable) ? "working" : "none"
              ),
  ]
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

/**
 * `surfaces` is what the Mac's own setting allows; undefined while no relay is set. The owner is asked
 * to choose before the two are linked, so a list they signed counts then too.
 */
export function claudeFacts(
  db: DatabaseSync,
  seen: Pick<Seen, "assistant">,
  surfaces: readonly AssistantSurface[] | undefined
): Fact[] {
  if (surfaces === undefined) {
    const { verified, table } = assistantAccessView(db, [])
    return [
      fact("claude.link", "off"),
      ...(verified && table.tools.length > 0
        ? [fact("claude.tools", "chosen")]
        : []),
    ]
  }
  const status = seen.assistant?.()
  const link = status === undefined ? undefined : LINKS[status.state]
  const { verified, table, tools } = assistantAccessView(db, surfaces)
  return [
    ...(link === undefined ? [] : [fact("claude.link", link)]),
    fact(
      "claude.tools",
      !verified
        ? "unsigned"
        : table.tools.length === 0
          ? "suggested"
          : tools.some(({ enabled, group }) => enabled && group !== "status")
            ? "chosen"
            : "none"
    ),
    ...(status === undefined
      ? []
      : [
          status.lastCallAt === undefined
            ? fact("claude.last-call", "never")
            : fact("claude.last-call", "called", dayOf(status.lastCallAt)),
        ]),
  ]
}
