import { displayName } from "@/lib/connectors"
import type { ThingsTodos } from "@/lib/queue/todos"
import { thingHref } from "@/lib/things"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  gateAuditActionLabel,
  MODEL_PARTIES,
  validateGateAuditChainStatus,
  validateGateAuditPage,
  validateGateIntentHistory,
  type GateAuditChainStatus,
  type GateAuditPage,
  type GateAuditPageRequest,
  type GateIntentHistory,
} from "@eido/schemas"

export type AuditEntry = GateAuditPage["entries"][number]
/** What one party changed one after another, as the gate counts it from the log. */
export type AuditRun = NonNullable<GateAuditPage["runs"]>[number]
export type HistoryEntry = GateIntentHistory["entries"][number]

const PAGE_SIZE = 50
const AUDIT_URL = "/api/gate/audit"
const CHAIN_URL = "/api/gate/audit/chain"

const historyUrl = (intentId: string) =>
  `/api/gate/approvals/${encodeURIComponent(intentId)}/history`

/** Opens one change with every step it took. */
export const intentHref = (intentId: string) =>
  thingHref("done", { intent: intentId })

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The gate records an intent's UUID as the target of that intent's rows. */
export function intentIdOf(entry: AuditEntry): string | null {
  return UUID.test(entry.target) ? entry.target : null
}

export type RowKind = "alert" | "refused" | "normal"

/** Verification mismatches are alerts; refusals and rejections are policy refusals. */
export function rowKind(action: string): RowKind {
  if (/^alert\.|mismatch/.test(action)) return "alert"
  if (/refus|reject|invalid|forbidden|disabled_/.test(action)) return "refused"
  return "normal"
}

export const ROW_KIND_LABEL: Readonly<Record<RowKind, string | null>> = {
  alert: "Alert",
  refused: "Refused",
  normal: null,
}

/**
 * An audit action in plain words. One this version has no words for, which only a newer gate
 * writes, is its code read out as words.
 */
export function formatAction(action: string): string {
  const label = gateAuditActionLabel(action)
  if (label !== undefined) return label
  const words = action.replace(/[._]+/g, " ").trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * The connector a row is about, or the model outside eido that was asked, for the rows whose words
 * do not name it already.
 */
export function entryConnector(entry: AuditEntry): string | null {
  if (entry.action === "inference.remote")
    return MODEL_PARTIES.find(({ id }) => id === entry.target)?.name ?? null
  return /^(?:connector\.|egress_|grant_revoked$)/.test(entry.action)
    ? displayName(entry.target)
    : null
}

/** What a row says happened: the gate's own sentence when it sent one, else the action's label. */
export function entryTitle(entry: AuditEntry): string {
  return entry.description ?? formatAction(entry.action)
}

/**
 * Which to-do, reminder or event a row is about: its own title, else what Things calls the to-do.
 * Undefined for a row about anything else, mail included.
 */
export function entryName(
  entry: AuditEntry,
  todos: ThingsTodos
): string | undefined {
  if (entry.title !== undefined) return entry.title
  return entry.thingsTodoId === undefined
    ? undefined
    : todos.get(entry.thingsTodoId)?.title || undefined
}

const ACTOR_LABEL = {
  you: "you",
  auto: "eido on its own",
  gate: "eido",
} as const

/**
 * Who a row is by. An AI outside eido is asked for one thing, to answer a question the owner typed
 * (ADR 0012), so that is never something eido did on its own, whoever the gate says wrote the row.
 */
export const entryActor = (
  entry: Pick<AuditEntry, "action" | "displayActor">
): AuditEntry["displayActor"] =>
  entry.action === "inference.remote" ? "you" : entry.displayActor

/** The same in words, for the end of a row's line. */
export const actorWords = (
  entry: Pick<AuditEntry, "action" | "displayActor">
): string =>
  entry.action === "inference.remote"
    ? "for your question"
    : ACTOR_LABEL[entry.displayActor]

/** "Oct 18, 2026, 9:04:12 AM" in the viewer's locale and time zone. */
export function formatTimestamp(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(new Date(iso))
}

/** "9:04 AM to 9:12 AM", or one time when both fall in the same minute. */
export function formatSpan(from: string, to: string): string {
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" })
  const [start, end] = [from, to].map((iso) => time.format(new Date(iso)))
  return start === end ? `${start}` : `${start} to ${end}`
}

export function formatTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { timeStyle: "medium" }).format(
    new Date(iso)
  )
}

/** "Today, 9:04 AM", "Yesterday, 9:04 AM" or "Oct 16, 9:04 AM", in the viewer's locale and zone. */
export function formatDayTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso)
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  const key = localDayKey(date)
  const day =
    key === localDayKey(now)
      ? "Today"
      : key === localDayKey(yesterday)
        ? "Yesterday"
        : new Intl.DateTimeFormat(undefined, {
            month: "short",
            day: "numeric",
            ...(date.getFullYear() === now.getFullYear()
              ? {}
              : { year: "numeric" }),
          }).format(date)
  const time = new Intl.DateTimeFormat(undefined, {
    timeStyle: "short",
  }).format(date)
  return `${day}, ${time}`
}

/** The same inside a line: "today, 9:04 AM". */
export const dayTimeWithin = (iso: string, now?: Date): string =>
  formatDayTime(iso, now).replace(/^(?:Today|Yesterday)/, (day) =>
    day.toLowerCase()
  )

export type DayGroup = { key: string; label: string; entries: AuditEntry[] }

function localDayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Groups entries (already newest first) by the viewer's local calendar day, keeping order.
 * The label is "Today" or "Yesterday" relative to `now`, else a long date.
 */
export function groupByDay(
  entries: readonly AuditEntry[],
  now: Date = new Date()
): DayGroup[] {
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  const today = localDayKey(now)
  const prior = localDayKey(yesterday)
  const groups: DayGroup[] = []
  for (const entry of entries) {
    const date = new Date(entry.ts)
    const key = localDayKey(date)
    const last = groups.at(-1)
    if (last?.key === key) {
      last.entries.push(entry)
      continue
    }
    const label =
      key === today
        ? "Today"
        : key === prior
          ? "Yesterday"
          : new Intl.DateTimeFormat(undefined, { dateStyle: "full" }).format(
              date
            )
    groups.push({ key, label, entries: [entry] })
  }
  return groups
}

/** Appends a loaded page to the list without duplicates; order stays newest first. */
export function mergePage(
  loaded: readonly AuditEntry[],
  page: readonly AuditEntry[]
): AuditEntry[] {
  const seen = new Set(loaded.map((entry) => entry.seq))
  return [...loaded, ...page.filter((entry) => !seen.has(entry.seq))]
}

/** The owner signing in and out. A refused one is not among them: that is worth seeing. */
const SIGN_INS: ReadonlySet<string> = new Set([
  "session.created",
  "session.stepped_up",
  "session.elevation_used",
  "session.logged_out",
])

/**
 * The latest things done by one actor, one row for each change: its approval, its run and its undo
 * are separate entries, and the one that can be undone stands for them. `except` holds the changes
 * that are shown elsewhere. A sign-in is only in the full record.
 */
export function latestDeeds(
  entries: readonly AuditEntry[],
  actor: AuditEntry["displayActor"],
  except: readonly string[] = []
): AuditEntry[] {
  const deeds = new Map<string, AuditEntry>()
  for (const entry of entries) {
    if (SIGN_INS.has(entry.action)) continue
    const intentId = intentIdOf(entry)
    if (intentId !== null && except.includes(intentId)) continue
    const key = intentId ?? `entry ${String(entry.seq)}`
    const known = deeds.get(key)
    if (known === undefined || (known.undo === "none" && entry.undo !== "none"))
      deeds.set(key, entry)
  }
  return [...deeds.values()].filter((entry) => entryActor(entry) === actor)
}

/** Who asked for a change, from its own rows; undefined when they start after it was asked for. */
export function proposedBy(
  own: readonly AuditEntry[]
): "Claude" | "eido" | undefined {
  const did = (action: string) => own.some((entry) => entry.action === action)
  if (did("intent.remote_proposed")) return "Claude"
  return did("intent.proposed") ? "eido" : undefined
}

/** The cursor for the next page: the lowest seq loaded, or null when the gate said there is no more. */
export function nextCursor(
  loaded: readonly AuditEntry[],
  nextBefore: number | undefined
): number | null {
  if (nextBefore === undefined || loaded.length === 0) return null
  return Math.min(...loaded.map((entry) => entry.seq))
}

/**
 * Folds a re-read first page into the loaded list: the fresh rows replace every loaded row
 * at or above the page's lowest seq (new rows and updated undo projections), and loaded
 * rows below it stay. The cursor is the loaded one while older rows remain, else the page's.
 */
export function mergeRefresh(
  loaded: readonly AuditEntry[],
  cursor: number | null,
  fresh: readonly AuditEntry[],
  freshNextBefore: number | undefined
): { entries: AuditEntry[]; cursor: number | null } {
  if (fresh.length === 0) return { entries: [...loaded], cursor }
  const floor = Math.min(...fresh.map((entry) => entry.seq))
  const older = loaded.filter((entry) => entry.seq < floor)
  return {
    entries: [...fresh, ...older],
    cursor: older.length > 0 ? cursor : nextCursor(fresh, freshNextBefore),
  }
}

export function chainBrokenMessage(
  status: Extract<GateAuditChainStatus, { ok: false }>
): string {
  return status.brokenAtSeq >= 1
    ? `The record is broken at entry ${status.brokenAtSeq}. What comes after it can't be trusted.`
    : "The record failed its check, so it can't be trusted."
}

export type Failure =
  { status: "offline" } | { status: "unauthenticated" } | { status: "error" }

export type ChainLoad =
  { status: "ready"; chain: GateAuditChainStatus } | Failure
export type AuditLoad =
  | {
      status: "ready"
      entries: AuditEntry[]
      runs: AuditRun[]
      nextBefore: number | undefined
    }
  | Failure
export type HistoryLoad = { status: "ready"; entries: HistoryEntry[] } | Failure

/**
 * One GET through the gate. Nothing read here is written to the device: audit data is
 * sensitive, so there is no cache and no storage. A TypeError is fetch's network failure.
 */
export async function read<T>(
  url: string,
  signal: AbortSignal,
  validate: (body: unknown) => { ok: true; value: T } | { ok: false },
  whenNotFound?: T,
  whenBadRequest?: () => Promise<{ status: "ready"; value: T } | Failure>
): Promise<{ status: "ready"; value: T } | Failure> {
  try {
    const response = await tracedFetch(url, { cache: "no-store", signal })
    if (response.status === 401) return { status: "unauthenticated" }
    if (response.status === 404 && whenNotFound !== undefined)
      return { status: "ready", value: whenNotFound }
    if (response.status === 400 && whenBadRequest !== undefined)
      return await whenBadRequest()
    if (!response.ok) return { status: "error" }
    const parsed = validate(await response.json())
    return parsed.ok
      ? { status: "ready", value: parsed.value }
      : { status: "error" }
  } catch (error) {
    if (!signal.aborted && error instanceof TypeError)
      return { status: "offline" }
    return { status: "error" }
  }
}

export async function loadChain(signal: AbortSignal): Promise<ChainLoad> {
  const result = await read(CHAIN_URL, signal, validateGateAuditChainStatus)
  return result.status === "ready"
    ? { status: "ready", chain: result.value }
    : result
}

/** Which rows to read: `actions`, `automatic` (see the page request's schema), or every row. */
export type AuditView = NonNullable<GateAuditPageRequest["view"]> | "all"

const auditUrl = (view: AuditView, before?: number) => {
  const query = new URLSearchParams({ limit: String(PAGE_SIZE) })
  if (before !== undefined) query.set("before", String(before))
  if (view !== "all") query.set("view", view)
  return `${AUDIT_URL}?${query}`
}

/**
 * One page of the audit log, newest first. A gate from before the views refuses the request; it
 * is then asked for every row, which is all such a gate can answer.
 */
export async function loadAudit(
  signal: AbortSignal,
  { view = "all", before }: { view?: AuditView; before?: number } = {}
): Promise<AuditLoad> {
  const everyRow = () =>
    read(auditUrl("all", before), signal, validateGateAuditPage)
  const result =
    view === "all"
      ? await everyRow()
      : await read(
          auditUrl(view, before),
          signal,
          validateGateAuditPage,
          undefined,
          everyRow
        )
  return result.status === "ready"
    ? {
        status: "ready",
        entries: result.value.entries,
        runs: result.value.runs ?? [],
        nextBefore: result.value.nextBefore,
      }
    : result
}

/** The most pages one run can take: it has at most 200 changes. */
const RUN_PAGES = 10

export type RunLoad =
  | {
      status: "ready"
      entries: AuditEntry[]
      /** Absent when the change was made on its own. */
      run: AuditRun | undefined
    }
  | Failure

/**
 * Every change of a run, one row each, newest first, however far back it goes. `id` is any change
 * of it.
 */
export async function loadRun(
  id: string,
  signal: AbortSignal
): Promise<RunLoad> {
  let entries: AuditEntry[] = []
  let run: AuditRun | undefined
  let before: number | undefined
  for (let page = 0; page < RUN_PAGES; page++) {
    const query = new URLSearchParams({ run: id, limit: String(PAGE_SIZE) })
    if (before !== undefined) query.set("before", String(before))
    const next = await read(
      `${AUDIT_URL}?${query}`,
      signal,
      validateGateAuditPage
    )
    if (next.status !== "ready") return next
    entries = mergePage(entries, next.value.entries)
    run ??= next.value.runs?.[0]
    before = next.value.nextBefore
    if (before === undefined) break
  }
  return { status: "ready", entries, run }
}

export async function loadHistory(
  intentId: string,
  signal: AbortSignal
): Promise<HistoryLoad> {
  // The gate answers 404 for an id that is not an intent: it has no history to show.
  const result = await read(
    historyUrl(intentId),
    signal,
    validateGateIntentHistory,
    { intentId, entries: [] }
  )
  return result.status === "ready"
    ? { status: "ready", entries: result.value.entries }
    : result
}
