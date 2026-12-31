import {
  ACCESS_AREAS,
  ACCESS_PARTIES,
  areasInWords,
  decide,
  LEAST_TO_ASK,
  validateCoreApiAskReaders,
  widest,
  type AccessArea,
  type GateAccessRules,
  type GateAccessView,
  type GateInferenceCapabilities,
  type InferenceVendor,
} from "@eido/schemas"
import { loadAccess } from "@/lib/access/api"
import { loadCapabilities } from "@/lib/admin/inference"
import { listed } from "@/lib/listed"
import { tracedFetch } from "@/lib/traced-fetch"

// The AI models outside eido, one row each: the key and model the gate holds for it, or for Apple's
// model whether Eido Helper is set up, and what the access rules let it read. The rules decide with the shared code, so this list and the access card
// cannot say different things.

const APPLE = "apple"

const inWords = (areas: readonly AccessArea[]): string =>
  listed(areas.map((area) => areasInWords([area])))

/**
 * What a question to a model can draw on, in a few words, or undefined when that is nothing. A count
 * is nothing here, because eido asks no model with one. An area it gets enough of only from some
 * people or about some topics is "parts of" that area.
 */
export function readsWords(
  rules: GateAccessRules,
  party: string
): string | undefined {
  const open = ACCESS_AREAS.filter(
    (area) => widest([rules], area, party).see >= LEAST_TO_ASK
  )
  const whole = open.filter(
    (area) => decide([rules], { area, groups: [] }, party).see >= LEAST_TO_ASK
  )
  if (whole.length === ACCESS_AREAS.length) return "All seven areas"
  const parts = open.filter((area) => !whole.includes(area))
  const words = [
    ...(whole.length === 0 ? [] : [inWords(whole)]),
    ...(parts.length === 0 ? [] : [`parts of ${inWords(parts)}`]),
  ].join(", and ")
  return words === ""
    ? undefined
    : words.charAt(0).toUpperCase() + words.slice(1)
}

export type OutsideModel = {
  /** Its id in the access rules. */
  party: string
  name: string
  /** `asks`: eido can ask it. `waits`: the rules open enough, and something it needs is missing. */
  state: "asks" | "waits" | "closed"
  says: string
  /** Its provider, for one the gate calls with the owner's key. */
  provider?: { vendor: InferenceVendor; key: boolean; model?: string }
}

export type OutsideData = {
  capabilities: GateInferenceCapabilities
  access: Pick<GateAccessView, "rules" | "verified">
  /** Whether Eido Helper is set up to ask Apple's model; undefined when core did not say. */
  apple: boolean | undefined
}

const nameOf = (party: string): string =>
  ACCESS_PARTIES.find(({ id }) => id === party)?.name ?? party

/** What stands between a provider and a question, or undefined when nothing does. */
function missing({
  key,
  model,
}: NonNullable<OutsideModel["provider"]>): string | undefined {
  if (!key) return "No key"
  return model === undefined ? "No model chosen" : undefined
}

/** What stands between Apple's model, which needs no key, and a question. */
const missingApple = (apple: boolean | undefined): string | undefined =>
  apple === true
    ? undefined
    : apple === false
      ? "Eido Helper isn’t set up for Apple’s model yet"
      : "Could not check whether Eido Helper is set up for it"

/** One row for each provider the gate can call, then Apple's model. */
export function outsideModels({
  capabilities,
  access: { rules, verified },
  apple,
}: OutsideData): OutsideModel[] {
  const row = (
    party: string,
    provider?: OutsideModel["provider"]
  ): OutsideModel => {
    // Rules that could not be checked let nothing leave the Mac.
    const reads = verified ? readsWords(rules, party) : undefined
    const lacks =
      provider === undefined ? missingApple(apple) : missing(provider)
    const says = (): string => {
      if (provider !== undefined && lacks !== undefined)
        return reads === undefined ? lacks : `${lacks}, so eido can’t ask it`
      if (!verified) return "Nothing until you sign your rules again"
      if (reads === undefined)
        return ACCESS_AREAS.some((area) => widest([rules], area, party).see > 0)
          ? "Only a count, so eido doesn’t ask it"
          : "No rule lets it read anything"
      if (lacks !== undefined) return lacks
      return provider !== undefined ||
        rules.lines.some((line) => line.party === party)
        ? reads
        : `${reads}, from the main dial`
    }
    return {
      party,
      name: nameOf(party),
      ...(provider === undefined ? {} : { provider }),
      state:
        reads === undefined ? "closed" : lacks === undefined ? "asks" : "waits",
      says: says(),
    }
  }
  return [
    ...capabilities.providers.map((provider) => row(provider.vendor, provider)),
    row(APPLE),
  ]
}

/** What one of the owner's old routes did, now that it has stopped. */
export function endedWords({
  name,
  to,
  mail,
}: GateInferenceCapabilities["ended"][number]): string {
  const where = to.length === 0 ? "another model" : listed(to.map(nameOf))
  return mail
    ? `“${name}” sent Proton mail to ${where} to be summed up.`
    : `“${name}” sent questions to ${where}.`
}

export type OutsideLoad =
  | { status: "ready"; data: OutsideData }
  | { status: "expired" }
  | { status: "unreachable" }
  | { status: "error" }

const READERS_URL = "/api/core/ask/readers"
/** How long the list waits for core, which may be busy, before it shows without its answer. */
export const APPLE_WAIT_MS = 3000

/** What core says of Apple's model, or undefined when it says nothing. */
async function readApple(signal?: AbortSignal): Promise<boolean | undefined> {
  try {
    const response = await tracedFetch(READERS_URL, {
      cache: "no-store",
      signal,
    })
    if (!response.ok) return undefined
    const checked = validateCoreApiAskReaders(await response.json())
    return checked.ok ? checked.value.apple : undefined
  } catch {
    return undefined
  }
}

/** The rest of the list comes from the gate, so a core that does not answer must not hold it up. */
const loadApple = (signal?: AbortSignal): Promise<boolean | undefined> =>
  Promise.race([
    readApple(signal),
    new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), APPLE_WAIT_MS)
    }),
  ])

/** Reads the providers and the rules together: a row says nothing true with only one of them. */
export async function loadOutside(signal?: AbortSignal): Promise<OutsideLoad> {
  const [capabilities, access, apple] = await Promise.all([
    loadCapabilities(signal),
    loadAccess(signal),
    loadApple(signal),
  ])
  if (capabilities.kind === "expired" || access.status === "expired")
    return { status: "expired" }
  if (capabilities.kind === "unreachable" || access.status === "unreachable")
    return { status: "unreachable" }
  if (capabilities.kind !== "ok" || access.status !== "ready")
    return { status: "error" }
  return {
    status: "ready",
    data: { capabilities: capabilities.value, access: access.view, apple },
  }
}
