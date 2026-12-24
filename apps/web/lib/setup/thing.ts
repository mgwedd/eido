/** What every card of the chat gets: what it was opened with, and how much room it has. */
export type ThingProps = {
  params: Readonly<Record<string, string>>
  /** "card" sits in the chat, "full" lies over it. */
  size: "card" | "full"
}

/** The link that opens a card in the chat. */
export function thingHref(
  kind: string,
  params: Readonly<Record<string, string>> = {}
): string {
  return `/?${new URLSearchParams({ open: kind, ...params }).toString()}`
}
