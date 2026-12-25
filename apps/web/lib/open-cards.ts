import {
  isThingKind,
  paramsOf,
  type ThingKind,
  type ThingParams,
} from "@/lib/things"

/** A card of the main chat as this tab keeps it: which thing, never what it shows. */
export type KeptCard = {
  id: string
  kind: ThingKind
  params: ThingParams
  folded: boolean
}

const KEY = "eido.cards"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function keptCard(value: unknown): KeptCard | undefined {
  if (!isRecord(value)) return undefined
  const { id, kind, params, folded } = value
  if (typeof id !== "string" || typeof kind !== "string" || !isThingKind(kind))
    return undefined
  const query = new URLSearchParams()
  for (const [name, param] of Object.entries(isRecord(params) ? params : {}))
    if (typeof param === "string") query.set(name, param)
  return { id, kind, params: paramsOf(kind, query), folded: folded === true }
}

/** The cards a reload brings back. Anything this version does not know is left out. */
export function readOpenCards(): KeptCard[] {
  try {
    const stored: unknown = JSON.parse(
      window.sessionStorage.getItem(KEY) ?? "[]"
    )
    return Array.isArray(stored)
      ? stored.flatMap((value) => keptCard(value) ?? [])
      : []
  } catch {
    return []
  }
}

export function saveOpenCards(cards: readonly KeptCard[]): void {
  try {
    if (cards.length === 0) window.sessionStorage.removeItem(KEY)
    else window.sessionStorage.setItem(KEY, JSON.stringify(cards))
  } catch {
    // Blocked storage: a reload opens the chat as new.
  }
}

export function clearOpenCards(): void {
  saveOpenCards([])
  setChatPlace("/")
}

// Only for this load of the page: whoever asks is on it.
let place = "/"

/** Where the owner is in the chat, as an address: its own stays clean. */
export function setChatPlace(href: string): void {
  place = href
}

/** The way back to that place after signing in again. */
export function chatPlace(): string {
  return place
}
