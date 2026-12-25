import {
  INFERENCE_VENDOR_HOSTS,
  validateGateInferenceCapabilities,
  validateGateInferenceKeySaved,
  validateGateInferenceRoutes,
  validateGateInferenceRoutesPrepared,
  validateGateInferenceRoutesSaved,
  validateInferenceTaskKind,
  type GateInferenceCapabilities,
  type GateInferenceRoutes,
  type GateInferenceRoutesPrepared,
  type InferenceBucket,
  type InferenceProvider,
  type InferenceTaskKind,
  type InferenceVendor,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import {
  controlChallenge,
  prepareControl,
  submitControl,
  type SubmitOutcome,
} from "@/lib/admin/control"
import type { Signer, Tapper } from "@/lib/admin/connectors"
import {
  changeStrength,
  isStale,
  narrow,
  opensAfterAll,
  settingHash,
} from "@/lib/narrow"
import { callGate, type GateOutcome } from "@/lib/admin/gate"

const ROUTES_PATH = "/inference/routes"
const CAPABILITIES_PATH = "/inference/capabilities"

/**
 * What the owner calls each kind of work. A record keyed by the schema's union, so a kind added
 * to the schema without a name here fails to compile; the order is the order shown.
 */
export const KIND_NAMES: Readonly<Record<InferenceTaskKind, string>> = {
  "ask.plan": "Planning a search",
  "ask.answer": "Answering questions",
  "ask.settings": "Questions about settings",
  "ask.route": "Reading what you ask",
  "ask.chat": "Small talk",
  "ask.remember": "Keeping what you tell it",
  "choice.resolve": "Picking an account or calendar",
  "conversation.compact": "Shortening long chats",
  "digest.summarize": "Summaries",
  "extraction.fields": "Facts in documents",
  "extraction.document_type": "Document types",
  "propose.intents": "Turning requests into steps",
  "propose.sensitivity": "Spotting private words",
  "reply.prepare": "Preparing replies",
  "voice.turn": "Voice",
  "clean.names": "Names in a text you clean",
}

/** "Planning a search, Voice": several kinds as the owner reads them. */
export const kindNames = (kinds: Iterable<InferenceTaskKind>): string =>
  [...kinds].map((kind) => KIND_NAMES[kind]).join(", ")

export const TASK_KINDS: readonly InferenceTaskKind[] = Object.keys(
  KIND_NAMES
).flatMap((name) => {
  const kind = validateInferenceTaskKind(name)
  return kind.ok ? [kind.value] : []
})

/** How each vendor is named on the page; keyed by the schema's union like the kinds above. */
export const VENDOR_LABELS: Readonly<Record<InferenceVendor, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  lumo: "Lumo",
}

export const vendorHost = (vendor: InferenceVendor): string =>
  INFERENCE_VENDOR_HOSTS[vendor]

/** The limits the gate enforces on a bucket list; the page checks the same before it asks. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const MAX_INPUT_TOKENS = 1_000_000
export const KEY_PATTERN = /^[!-~]{8,512}$/

// ---------------------------------------------------------------------------
// The draft
// ---------------------------------------------------------------------------

export type DraftVendor = {
  vendor: InferenceVendor
  model: string
  headroomProxy: boolean
}

export type DraftProvider = "local" | "apple-on-device" | DraftVendor

/** A bucket as the page edits it. `key` is the page's own id; the gate never sees it. */
export type DraftBucket = {
  key: string
  name: string
  kinds: readonly InferenceTaskKind[]
  /** The text of the field: empty means no limit. */
  maxInputTokens: string
  provider: DraftProvider
  steps: readonly DraftProvider[]
}

export type ProviderKind = "local" | "apple-on-device" | "vendor"

export const providerKind = (provider: DraftProvider): ProviderKind =>
  typeof provider === "string" ? provider : "vendor"

export function providerLabel(provider: DraftProvider): string {
  if (provider === "local") return "Local model"
  if (provider === "apple-on-device") return "Apple on-device"
  return provider.model === ""
    ? VENDOR_LABELS[provider.vendor]
    : `${VENDOR_LABELS[provider.vendor]} ${provider.model}`
}

/** The provider and how it is reached: "Anthropic example-1 through Headroom". */
export function providerWay(provider: DraftProvider | InferenceProvider) {
  const way = typeof provider === "string" ? provider : draftProvider(provider)
  return typeof way !== "string" && way.headroomProxy
    ? `${providerLabel(way)} through Headroom`
    : providerLabel(way)
}

/** Everyone a route's work may go to, in the order they are tried. */
export const routeProviders = (
  bucket: Pick<InferenceBucket, "provider" | "escalateTo">
): InferenceProvider[] => [bucket.provider, ...(bucket.escalateTo ?? [])]

function sameProvider(a: DraftProvider, b: DraftProvider): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b
  return (
    a.vendor === b.vendor &&
    a.model === b.model &&
    a.headroomProxy === b.headroomProxy
  )
}

function draftProvider(
  provider: DraftProvider | InferenceProvider
): DraftProvider {
  if (typeof provider === "string") return provider
  return {
    vendor: provider.vendor,
    model: provider.model,
    headroomProxy: provider.headroomProxy === true,
  }
}

/** The provider as the gate takes it; `headroomProxy` is sent only when on. */
function wireProvider(provider: DraftProvider): InferenceProvider {
  if (typeof provider === "string") return provider
  return {
    vendor: provider.vendor,
    model: provider.model,
    ...(provider.headroomProxy ? { headroomProxy: true } : {}),
  }
}

export function fromRoutes(routes: GateInferenceRoutes): DraftBucket[] {
  return routes.buckets.map((bucket, index) => ({
    key: `saved-${index}`,
    name: bucket.name,
    kinds: bucket.kinds,
    maxInputTokens:
      bucket.maxInputTokens === undefined ? "" : String(bucket.maxInputTokens),
    provider: draftProvider(bucket.provider),
    steps: (bucket.escalateTo ?? []).map(draftProvider),
  }))
}

/** The one kind that can carry Proton mail to a vendor (ADR 0012, Lumo amendment). */
const PROTON_MAIL_KIND: InferenceTaskKind = "digest.summarize"

/**
 * Whether a bucket sends mail from Proton Mail to a vendor: it takes that kind alone and has a
 * vendor in its chain. Only then does the signed list name the source, so what the owner signs
 * says which mail may leave.
 */
export const sendsProtonMail = (
  bucket: Pick<DraftBucket, "kinds" | "provider" | "steps">
): boolean =>
  bucket.kinds.length === 1 &&
  bucket.kinds[0] === PROTON_MAIL_KIND &&
  vendorProviders(bucket).length > 0

function wireBucket(bucket: DraftBucket): InferenceBucket {
  const limit = bucket.maxInputTokens.trim()
  return {
    name: bucket.name,
    kinds: [...bucket.kinds],
    ...(sendsProtonMail(bucket) ? { sources: ["proton-mail"] } : {}),
    ...(limit === "" ? {} : { maxInputTokens: Number(limit) }),
    provider: wireProvider(bucket.provider),
    ...(bucket.steps.length === 0
      ? {}
      : { escalateTo: bucket.steps.map(wireProvider) }),
  }
}

export const toRoutes = (
  draft: readonly DraftBucket[]
): GateInferenceRoutes => ({
  buckets: draft.map(wireBucket),
})

let created = 0

/** A new, empty bucket for the editor; it is not in the list until applied. */
export function newBucket(): DraftBucket {
  created += 1
  return {
    key: `new-${created}`,
    name: "",
    kinds: [],
    maxInputTokens: "",
    provider: "local",
    steps: [],
  }
}

type VendorRules = Pick<
  GateInferenceCapabilities,
  "remoteEligibleKinds" | "protonMailVendors" | "vendors"
>

/** The vendors that may serve a bucket with these kinds, in the gate's order. */
export function vendorsFor(
  kinds: readonly InferenceTaskKind[],
  capabilities: VendorRules
): InferenceVendor[] {
  if (kinds.every((kind) => capabilities.remoteEligibleKinds.includes(kind)))
    return [...capabilities.vendors]
  return kinds.length === 1 && kinds[0] === PROTON_MAIL_KIND
    ? capabilities.vendors.filter((vendor) =>
        capabilities.protonMailVendors.includes(vendor)
      )
    : []
}

/** A vendor provider to start from; the model is the owner's to type. */
export function newVendorProvider(
  capabilities: VendorRules,
  kinds: readonly InferenceTaskKind[]
): DraftVendor | undefined {
  const vendor = vendorsFor(kinds, capabilities)[0]
  return vendor === undefined
    ? undefined
    : { vendor, model: "", headroomProxy: false }
}

// ---------------------------------------------------------------------------
// Rules the page enforces (the gate enforces them again)
// ---------------------------------------------------------------------------

export type BucketProblems = {
  name?: string
  kinds?: string
  maxInputTokens?: string
  provider?: string
  steps?: string
}

const isVendor = (provider: DraftProvider): provider is DraftVendor =>
  typeof provider !== "string"

/** The vendor providers a bucket names, primary first. */
const vendorProviders = (
  bucket: Pick<DraftBucket, "provider" | "steps">
): DraftVendor[] => [bucket.provider, ...bucket.steps].filter(isVendor)

/** Kinds that may not leave this Mac, out of those a bucket takes. */
export function localOnlyKinds(
  kinds: readonly InferenceTaskKind[],
  capabilities: VendorRules
): InferenceTaskKind[] {
  if (kinds.length > 0 && vendorsFor(kinds, capabilities).length > 0) return []
  return kinds.filter(
    (kind) => !capabilities.remoteEligibleKinds.includes(kind)
  )
}

function modelProblem(provider: DraftProvider): string | undefined {
  if (isVendor(provider) && !MODEL_PATTERN.test(provider.model))
    return "Model needs 1–64 characters: letters, digits, . _ : -, starting with a letter or digit."
  return undefined
}

/**
 * The kinds of `kinds` that an earlier bucket also holds, with that bucket's name. Such a kind
 * reaches the later bucket only when every earlier match is skipped, for example when the
 * request is longer than the earlier bucket's input limit.
 */
export function fallThroughKinds(
  kinds: readonly InferenceTaskKind[],
  earlier: readonly DraftBucket[]
): Map<InferenceTaskKind, string[]> {
  const found = new Map<InferenceTaskKind, string[]>()
  for (const kind of kinds) {
    const names = earlier
      .filter((bucket) => bucket.kinds.includes(kind))
      .map((bucket) => bucket.name)
    if (names.length > 0) found.set(kind, names)
  }
  return found
}

/** What is wrong with one bucket, against the rest of the list. Empty when it can be applied. */
export function bucketProblems(
  bucket: DraftBucket,
  others: readonly DraftBucket[],
  capabilities: GateInferenceCapabilities
): BucketProblems {
  const problems: BucketProblems = {}
  if (!NAME_PATTERN.test(bucket.name))
    problems.name =
      "Use 1–64 characters: letters, digits, spaces, . _ -, starting with a letter or digit."
  else if (others.some((other) => other.name === bucket.name))
    problems.name = "Another route already has this name."

  if (bucket.kinds.length === 0)
    problems.kinds = "Pick at least one kind of work."

  const limit = bucket.maxInputTokens.trim()
  if (limit !== "") {
    const value = Number(limit)
    if (!/^\d+$/.test(limit) || value < 1 || value > MAX_INPUT_TOKENS)
      problems.maxInputTokens = "Use a whole number from 1 to 1,000,000."
  }

  const provider = modelProblem(bucket.provider)
  if (provider !== undefined) problems.provider = provider
  const step = bucket.steps.map(modelProblem).find((text) => text !== undefined)
  if (step !== undefined) problems.steps = step

  const blocked = localOnlyKinds(bucket.kinds, capabilities)
  if (blocked.length > 0 && vendorProviders(bucket).length > 0)
    problems.provider ??= `Stays on this Mac: ${kindNames(blocked)}. Remove it or use a provider on this Mac.`
  const refused = vendorProviders(bucket).find(
    ({ vendor }) => !vendorsFor(bucket.kinds, capabilities).includes(vendor)
  )
  if (blocked.length === 0 && bucket.kinds.length > 0 && refused !== undefined)
    problems.provider ??= `${VENDOR_LABELS[refused.vendor]} cannot take: ${kindNames(bucket.kinds)}. Pick another vendor or a provider on this Mac.`
  if (
    vendorProviders(bucket).some(
      ({ vendor, headroomProxy }) => vendor === "lumo" && headroomProxy
    )
  )
    problems.provider ??= "Headroom cannot reach Lumo. Turn Headroom off."
  return problems
}

export const hasProblems = (problems: BucketProblems): boolean =>
  Object.keys(problems).length > 0

/** Why the list cannot be signed yet, or undefined. */
export function listProblem(
  draft: readonly DraftBucket[],
  capabilities: GateInferenceCapabilities
): string | undefined {
  if (draft.length > capabilities.maxBuckets)
    return `There is room for ${capabilities.maxBuckets} routes.`
  const bad = draft.find((bucket) =>
    hasProblems(
      bucketProblems(
        bucket,
        draft.filter((other) => other.key !== bucket.key),
        capabilities
      )
    )
  )
  return bad === undefined ? undefined : `${bad.name || "A route"} needs a fix.`
}

/** Missing keys on the vendors a bucket names, as the card's flag line, or undefined. */
export function keyFlag(
  bucket: DraftBucket,
  keySet: (vendor: InferenceVendor) => boolean
): string | undefined {
  const primary = bucket.provider
  if (isVendor(primary) && !keySet(primary.vendor))
    return `No ${VENDOR_LABELS[primary.vendor]} key. ${
      bucket.steps.length > 0
        ? "Skips to step 1."
        : "Falls back to the local model."
    }`
  for (const [index, step] of bucket.steps.entries())
    if (isVendor(step) && !keySet(step.vendor))
      return `No ${VENDOR_LABELS[step.vendor]} key. Step ${index + 1} is skipped.`
  return undefined
}

/** Where a signed list sends work outside this Mac. */
export type OutsideUse = {
  /** The vendors that can get work: named in the list, with a key. */
  vendors: string[]
  /** How many kinds of work can reach them. */
  kinds: number
  /** Named in the list but without a key, so their requests stay on the local model. */
  noKey: string[]
}

export function outsideUse(
  buckets: readonly DraftBucket[],
  capabilities: Pick<GateInferenceCapabilities, "keys">
): OutsideUse {
  const vendors = new Set<string>()
  const noKey = new Set<string>()
  const kinds = new Set<InferenceTaskKind>()
  for (const bucket of buckets)
    for (const { vendor } of vendorProviders(bucket)) {
      const set = capabilities.keys.some((k) => k.vendor === vendor && k.set)
      ;(set ? vendors : noKey).add(VENDOR_LABELS[vendor])
      if (set) for (const kind of bucket.kinds) kinds.add(kind)
    }
  return { vendors: [...vendors], kinds: kinds.size, noKey: [...noKey] }
}

// ---------------------------------------------------------------------------
// Editing helpers (pure, so the components stay thin)
// ---------------------------------------------------------------------------

export function toggleKind(
  bucket: DraftBucket,
  kind: InferenceTaskKind
): DraftBucket {
  const kinds = bucket.kinds.includes(kind)
    ? bucket.kinds.filter((existing) => existing !== kind)
    : TASK_KINDS.filter(
        (known) => known === kind || bucket.kinds.includes(known)
      )
  return { ...bucket, kinds }
}

/** Moves item `index` by `delta` places; the list is returned as is when it cannot move. */
export function moveItem<T>(
  items: readonly T[],
  index: number,
  delta: -1 | 1
): T[] {
  const target = index + delta
  const item = items[index]
  if (item === undefined || target < 0 || target >= items.length)
    return [...items]
  const next = [...items]
  next.splice(index, 1)
  next.splice(target, 0, item)
  return next
}

export function replaceAt<T>(items: readonly T[], index: number, item: T): T[] {
  return items.map((existing, at) => (at === index ? item : existing))
}

export function removeAt<T>(items: readonly T[], index: number): T[] {
  return items.filter((_, at) => at !== index)
}

/** The provider a segmented choice starts from. */
export function providerFor(
  kind: ProviderKind,
  capabilities: VendorRules,
  current: DraftProvider,
  kinds: readonly InferenceTaskKind[]
): DraftProvider | undefined {
  if (kind === "vendor")
    return isVendor(current) ? current : newVendorProvider(capabilities, kinds)
  return kind
}

// ---------------------------------------------------------------------------
// What changed
// ---------------------------------------------------------------------------

export type ChangeStatus = "added" | "removed" | "edited" | "unchanged"

export type ChangeRow = {
  key: string
  name: string
  status: ChangeStatus
  detail: string
}

const limitText = (text: string): string =>
  text.trim() === "" ? "no limit" : text.trim()

function stepChanges(
  before: readonly DraftProvider[],
  after: readonly DraftProvider[]
): string[] {
  const out: string[] = []
  const count = Math.max(before.length, after.length)
  for (let index = 0; index < count; index += 1) {
    const was = before[index]
    const now = after[index]
    const step = `step ${index + 1}`
    if (was === undefined && now !== undefined)
      out.push(`${step} ${providerWay(now)} added`)
    else if (was !== undefined && now === undefined)
      out.push(`${step} ${providerWay(was)} removed`)
    else if (was !== undefined && now !== undefined && !sameProvider(was, now))
      out.push(`${step} ${providerWay(was)} → ${providerWay(now)}`)
  }
  return out
}

function describeChange(before: DraftBucket, after: DraftBucket): string[] {
  const out: string[] = []
  if (before.name !== after.name)
    out.push(`Name ${before.name} → ${after.name}`)
  const added = after.kinds.filter((kind) => !before.kinds.includes(kind))
  const dropped = before.kinds.filter((kind) => !after.kinds.includes(kind))
  if (added.length > 0) out.push(`${kindNames(added)} added`)
  if (dropped.length > 0) out.push(`${kindNames(dropped)} removed`)
  if (before.maxInputTokens.trim() !== after.maxInputTokens.trim())
    out.push(
      `Max input ${limitText(before.maxInputTokens)} → ${limitText(after.maxInputTokens)}`
    )
  if (!sameProvider(before.provider, after.provider))
    out.push(
      `Provider ${providerWay(before.provider)} → ${providerWay(after.provider)}`
    )
  return [...out, ...stepChanges(before.steps, after.steps)]
}

/** One row per bucket of the new list, then one per bucket that was dropped. */
export function summarize(
  saved: readonly DraftBucket[],
  draft: readonly DraftBucket[]
): ChangeRow[] {
  const savedByKey = new Map(saved.map((bucket) => [bucket.key, bucket]))
  const draftKeys = new Set(draft.map((bucket) => bucket.key))
  const savedRank = saved
    .filter((bucket) => draftKeys.has(bucket.key))
    .map((bucket) => bucket.key)
  const draftRank = draft
    .filter((bucket) => savedByKey.has(bucket.key))
    .map((bucket) => bucket.key)

  const rows: ChangeRow[] = draft.map((bucket) => {
    const before = savedByKey.get(bucket.key)
    if (before === undefined)
      return {
        key: bucket.key,
        name: bucket.name,
        status: "added",
        detail: `${providerWay(bucket.provider)} · ${kindNames(bucket.kinds)}`,
      }
    const parts = describeChange(before, bucket)
    const from = savedRank.indexOf(bucket.key)
    const to = draftRank.indexOf(bucket.key)
    if (from !== to) parts.push(`moved from position ${from + 1} to ${to + 1}`)
    return {
      key: bucket.key,
      name: bucket.name,
      status: parts.length === 0 ? "unchanged" : "edited",
      detail: parts.join(" · "),
    }
  })
  for (const bucket of saved)
    if (!draftKeys.has(bucket.key))
      rows.push({
        key: bucket.key,
        name: bucket.name,
        status: "removed",
        detail: "",
      })
  return rows
}

export const changedRows = (rows: readonly ChangeRow[]): ChangeRow[] =>
  rows.filter((row) => row.status !== "unchanged")

export const STATUS_LABELS: Readonly<Record<ChangeStatus, string>> = {
  added: "Added",
  removed: "Removed",
  edited: "Edited",
  unchanged: "Unchanged",
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export type InferenceData = {
  routes: GateInferenceRoutes
  capabilities: GateInferenceCapabilities
}

/** Reads the signed list and what the page may offer, together. */
export async function loadInference(
  signal?: AbortSignal
): Promise<GateOutcome<InferenceData>> {
  const [routes, capabilities] = await Promise.all([
    callGate(ROUTES_PATH, validateGateInferenceRoutes, { signal }),
    callGate(CAPABILITIES_PATH, validateGateInferenceCapabilities, { signal }),
  ])
  if (routes.kind !== "ok") return routes
  if (capabilities.kind !== "ok") return capabilities
  return {
    kind: "ok",
    status: 200,
    value: { routes: routes.value, capabilities: capabilities.value },
  }
}

export const loadCapabilities = (signal?: AbortSignal) =>
  callGate(CAPABILITIES_PATH, validateGateInferenceCapabilities, { signal })

/** What a signed save or a key change came to. */
export type SaveResult =
  | { kind: "saved" }
  | { kind: "cancelled" }
  | { kind: "expired" }
  | { kind: "refused"; reason: string }

/** `stale`: another list is in force than the one the change was made from. Nothing was saved. */
export type RoutesSaveResult = SaveResult | { kind: "stale" }

/** The gate's own words, with each kind of work under the name the owner knows. */
const inPlainKinds = (message: string): string =>
  TASK_KINDS.reduce(
    (text, kind) => text.replaceAll(kind, `"${KIND_NAMES[kind]}"`),
    message
  )

/** The gate's own words for a refusal, or ours when it gave none. */
function reasonOf(
  outcome: Exclude<
    GateOutcome<unknown> | SubmitOutcome<unknown> | { kind: "mismatch" },
    { kind: "ok" } | { kind: "cancelled" }
  >,
  subject: string
): string {
  switch (outcome.kind) {
    case "unreachable":
      return "no answer from your Mac"
    case "expired":
      return "the sign-in ended"
    case "step-up":
      return "it needs your passkey again"
    case "invalid":
      return "eido's answer could not be read"
    case "mismatch":
      return `eido prepared another ${subject}, so nothing was signed`
    case "refused":
      if (outcome.code === "verification_failed")
        return "your passkey was not accepted"
      return outcome.message === undefined
        ? `eido refused it (${outcome.code})`
        : inPlainKinds(outcome.message)
  }
}

/** Recomputes on this device what the gate should have prepared for `routes`. */
export async function checkedRoutes(
  routes: GateInferenceRoutes,
  prepared: GateInferenceRoutesPrepared
): Promise<boolean> {
  const sent = canonicalize(routes)
  const returned = canonicalize(prepared.routes)
  if (sent.length !== returned.length || sent.some((b, i) => b !== returned[i]))
    return false
  const payloadHash = await sha256(returned)
  if (payloadHash !== prepared.payloadHash) return false
  return (
    (await controlChallenge({
      purpose: "policy.set",
      target: "inference-routes",
      id: prepared.id,
      payloadHash,
      nonce: prepared.nonce,
    })) === prepared.challenge
  )
}

/**
 * Replaces `inForce`, the list the draft was made from. A list that only takes routes away is stored on a tap. Any other is
 * prepared, checked on this device to be exactly this list, shown for signing, and on Sign sent as
 * the gate prepared it with the assertion.
 */
export async function saveRoutes(
  { signed, tapped }: { signed: Signer; tapped: Tapper },
  inForce: GateInferenceRoutes,
  draft: readonly DraftBucket[],
  fields: readonly (readonly [string, string])[]
): Promise<RoutesSaveResult> {
  const routes = toRoutes(draft)
  const replaces = await settingHash(inForce)
  if (changeStrength("inference-routes", inForce, routes) === "tap") {
    const closed = await tapped({ action: "Remove these routes", fields }, () =>
      narrow("inference-routes", routes, replaces)
    )
    if (closed.kind === "ok") return { kind: "saved" }
    if (closed.kind === "cancelled") return { kind: "cancelled" }
    if (isStale(closed)) return { kind: "stale" }
    if (!opensAfterAll(closed))
      return { kind: "refused", reason: reasonOf(closed, "list") }
  }
  const prepared = await callGate(
    "/inference/routes/prepare",
    validateGateInferenceRoutesPrepared,
    {
      method: "POST",
      body: { routes, replaces },
    }
  )
  if (prepared.kind === "expired") return { kind: "expired" }
  if (isStale(prepared)) return { kind: "stale" }
  if (prepared.kind !== "ok")
    return { kind: "refused", reason: reasonOf(prepared, "list") }
  if (!(await checkedRoutes(routes, prepared.value)))
    return { kind: "refused", reason: reasonOf({ kind: "mismatch" }, "list") }
  const outcome = await signed(
    {
      action: `Save ${draft.length} ${draft.length === 1 ? "route" : "routes"}`,
      fields,
      payloadHash: prepared.value.payloadHash,
    },
    () =>
      submitControl(
        prepared.value,
        "/inference/routes/complete",
        validateGateInferenceRoutesSaved,
        () => ({ routes: prepared.value.routes }),
        "authorization"
      )
  )
  if (outcome.kind === "ok") return { kind: "saved" }
  if (outcome.kind === "cancelled") return { kind: "cancelled" }
  return { kind: "refused", reason: reasonOf(outcome, "list") }
}

/** What the key ceremony signs; the gate builds the same payload and the device compares. */
function keyPayload(vendor: InferenceVendor) {
  return {
    action: "inference.key.set",
    vendor,
    ...(vendor === "gemini"
      ? { notice: "use a billing-enabled (paid tier) key" }
      : {}),
  }
}

/** The text of a key, as the field holds it: nothing here keeps it. */
export type KeyReader = () => string

/** Seals a vendor's key in the gate's vault, signed with the passkey. */
export async function setKey(
  signed: Signer,
  vendor: InferenceVendor,
  readKey: KeyReader
): Promise<SaveResult> {
  if (!KEY_PATTERN.test(readKey().trim()))
    return {
      kind: "refused",
      reason: "a key is 8–512 printable characters with no spaces",
    }
  const prepared = await prepareControl({
    preparePath: "/inference/keys/prepare",
    prepareBody: { vendor, action: "set" },
    target: `inference_key:${vendor}`,
    payload: keyPayload(vendor),
  })
  if (prepared.kind === "expired") return { kind: "expired" }
  if (prepared.kind !== "ok")
    return { kind: "refused", reason: reasonOf(prepared, "key change") }
  const outcome = await signed(
    {
      action: `Set the ${VENDOR_LABELS[vendor]} key`,
      fields: [
        ["Vendor", VENDOR_LABELS[vendor]],
        ["Host", vendorHost(vendor)],
        ...(vendor === "gemini"
          ? [["Notice", "Use a billing-enabled (paid tier) key"] as const]
          : []),
      ],
      payloadHash: prepared.value.payloadHash,
    },
    () =>
      submitControl(
        prepared.value,
        "/inference/keys/set",
        validateGateInferenceKeySaved,
        () => ({ vendor, key: readKey().trim() }),
        "authorization"
      )
  )
  return keyResult(outcome)
}

/**
 * Deletes a vendor's key from the gate's vault. It only takes something away, so it needs the
 * session and no passkey (ADR 0023).
 */
export async function removeKey(
  tapped: Tapper,
  vendor: InferenceVendor
): Promise<SaveResult> {
  return keyResult(
    await tapped(
      {
        action: `Remove the ${VENDOR_LABELS[vendor]} key`,
        fields: [
          ["Vendor", VENDOR_LABELS[vendor]],
          ["Effect", "Deletes it from your Mac"],
        ],
      },
      () =>
        callGate("/inference/keys/remove", validateGateInferenceKeySaved, {
          method: "POST",
          body: { vendor },
        })
    )
  )
}

function keyResult(outcome: SubmitOutcome<unknown>): SaveResult {
  if (outcome.kind === "ok") return { kind: "saved" }
  if (outcome.kind === "cancelled") return { kind: "cancelled" }
  return { kind: "refused", reason: reasonOf(outcome, "key change") }
}

/** The line shown when a signed save did not go through. */
export function notSaved(reason: string): string {
  return `Not saved: ${reason.replace(/\.$/, "")}. Nothing changed.`
}
