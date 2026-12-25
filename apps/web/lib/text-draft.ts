import * as React from "react"
import {
  NO_WORDS,
  nextWords,
  openBox,
  type BoxChange,
  type BoxWords,
  type Words,
} from "@/lib/typed-words"

/** What is kept of what the owner typed: the question box, and the replies not sent yet. */
export type TextDraft = "ask" | "replies"

const DRAFTS: readonly TextDraft[] = ["ask", "replies"]
const key = (name: TextDraft) => `eido.${name}.draft`

// The page-lifetime copies: a switch of tabs in the app keeps them when storage is blocked, and a
// reload of the page finds the stored ones.
const kept = new Map<TextDraft, Words>()

/** Keeps what is in a box in this tab, and whether it was typed; an empty text forgets it. */
export function saveTextDraft(
  name: TextDraft,
  { text, typed }: Words = NO_WORDS
): void {
  kept.set(name, { text, typed })
  try {
    if (text === "") window.sessionStorage.removeItem(key(name))
    else
      window.sessionStorage.setItem(key(name), JSON.stringify({ text, typed }))
  } catch {
    // Blocked storage: the page-lifetime copy still carries it.
  }
}

function storedWords(stored: string): Words {
  try {
    const value: unknown = JSON.parse(stored)
    if (
      typeof value === "object" &&
      value !== null &&
      "text" in value &&
      typeof value.text === "string"
    )
      return {
        text: value.text,
        typed: "typed" in value && value.typed === true,
      }
  } catch {
    // Not JSON: an earlier version stored the words alone.
  }
  return { text: stored, typed: false }
}

export function readTextDraft(name: TextDraft): Words {
  const inPage = kept.get(name)
  if (inPage !== undefined) return inPage
  try {
    const stored = window.sessionStorage.getItem(key(name))
    if (stored === null) return NO_WORDS
    const words = storedWords(stored)
    kept.set(name, words)
    return words
  } catch {
    return NO_WORDS
  }
}

export function clearTextDrafts(): void {
  for (const name of DRAFTS) saveTextDraft(name)
}

const subscribeNever = () => () => {}

/** A text box's words, kept in this tab until they are sent, and whether the owner typed them. */
export function useTextDraft(
  name: TextDraft,
  box: React.RefObject<HTMLTextAreaElement | null>
): {
  words: Words
  onInput: (event: React.ChangeEvent<HTMLTextAreaElement>) => void
  putWords: (words: Words) => void
} {
  // The server renders an empty box, so the kept words come in after hydration.
  const opened = React.useSyncExternalStore(
    subscribeNever,
    () => readTextDraft(name),
    () => NO_WORDS
  )
  const [edited, setEdited] = React.useState<BoxWords>()
  // The newest words, for a change that comes long after the render it was made in.
  const newest = React.useRef<BoxWords>(undefined)
  const change = (made: BoxChange) => {
    const next = nextWords(newest.current ?? openBox(readTextDraft(name)), made)
    newest.current = next
    setEdited(next)
    saveTextDraft(name, next)
  }
  // Words a script wrote into the box show up only with the next key: they are not that key's.
  const rewritten = React.useRef(false)
  React.useEffect(() => {
    const element = box.current
    const look = () => {
      rewritten.current =
        element?.value !== (newest.current ?? readTextDraft(name)).text
    }
    element?.addEventListener("beforeinput", look)
    return () => element?.removeEventListener("beforeinput", look)
  }, [box, name])
  return {
    words: edited ?? opened,
    onInput: ({ target, nativeEvent }) =>
      change({
        by: "input",
        text: target.value,
        inputType:
          nativeEvent instanceof InputEvent && !rewritten.current
            ? nativeEvent.inputType
            : undefined,
      }),
    putWords: (words) => change({ by: "app", words }),
  }
}
