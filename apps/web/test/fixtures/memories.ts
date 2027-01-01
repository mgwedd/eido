import type { AskRemembered, CoreApiMemory } from "@eido/schemas"

// Made-up things an owner told eido.

const idOf = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

export const memory = (
  n: number,
  text: string,
  over: Partial<CoreApiMemory> = {}
): CoreApiMemory => ({
  id: idOf(n),
  text,
  origin: "chat",
  savedAt: "2026-12-24T12:00:00Z",
  suggestsRule: false,
  ...over,
})

export const shortEmails = memory(1, "I like short emails.")
export const windowSeat = memory(2, "Window seats on trains.", {
  origin: "list",
  savedAt: "2026-12-01T12:00:00Z",
  changedAt: "2026-12-20T12:00:00Z",
})
/** It reads like a rule about who may see something. */
export const kaiNever = memory(3, "Kai Mercer should never see my calendar.", {
  savedAt: "2025-11-05T12:00:00Z",
  suggestsRule: true,
})

/** Newest first, as core lists them. */
export const memories: readonly CoreApiMemory[] = [
  shortEmails,
  windowSeat,
  kaiNever,
]

export const rememberedNew: AskRemembered = {
  id: shortEmails.id,
  text: shortEmails.text,
  suggestsRule: false,
}
export const rememberedChange: AskRemembered = {
  id: windowSeat.id,
  text: windowSeat.text,
  before: "Aisle seats on trains.",
  suggestsRule: false,
}
export const rememberedRule: AskRemembered = {
  id: kaiNever.id,
  text: kaiNever.text,
  suggestsRule: true,
}
