import * as React from "react"

/** What is kept of what the owner typed: the question box, and the replies not sent yet. */
export type TextDraft = "ask" | "replies"

const DRAFTS: readonly TextDraft[] = ["ask", "replies"]
const key = (name: TextDraft) => `eido.${name}.draft`

// The page-lifetime copies: a switch of tabs in the app keeps them when storage is blocked, and a
// reload of the page finds the stored ones.
const kept = new Map<TextDraft, string>()

/** Keeps what is typed in a box in this tab; an empty text forgets it. */
export function saveTextDraft(name: TextDraft, text: string): void {
  kept.set(name, text)
  try {
    if (text === "") window.sessionStorage.removeItem(key(name))
    else window.sessionStorage.setItem(key(name), text)
  } catch {
    // Blocked storage: the page-lifetime copy still carries it.
  }
}

export function readTextDraft(name: TextDraft): string {
  const inPage = kept.get(name)
  if (inPage !== undefined) return inPage
  try {
    return window.sessionStorage.getItem(key(name)) ?? ""
  } catch {
    return ""
  }
}

export function clearTextDrafts(): void {
  for (const name of DRAFTS) saveTextDraft(name, "")
}

const subscribeNever = () => () => {}

/** A text box's words, kept in this tab until they are sent. */
export function useTextDraft(name: TextDraft): {
  text: string
  setText: (text: string) => void
} {
  // The server renders an empty box, so the kept words come in after hydration.
  const opened = React.useSyncExternalStore(
    subscribeNever,
    () => readTextDraft(name),
    () => ""
  )
  const [edited, setEdited] = React.useState<string>()
  return {
    text: edited ?? opened,
    setText: (next) => {
      setEdited(next)
      saveTextDraft(name, next)
    },
  }
}
