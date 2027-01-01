/** Words, and whether the owner typed every one of them: core saves a memory from no others. */
export type Words = { text: string; typed: boolean }

export const NO_WORDS: Words = { text: "", typed: true }

/** What is in a box with more words under it, so that neither replaces the other. */
export function wordsUnder(above: Words, below: Words): Words {
  if (above.text.trim() === "") return below
  // The same words again, for example a second press, are there already.
  if (below.text === "" || `\n${above.text}`.endsWith(`\n${below.text}`))
    return above
  return {
    text: `${above.text}\n${below.text}`,
    typed: above.typed && below.typed,
  }
}

/** The words in a text box, with what its undo can bring back. */
export type BoxWords = Words & {
  /** Since it opened it held typed words only, so an undo brings back no others. */
  onlyTyped: boolean
}

export type BoxChange =
  /** The box changed: `inputType` is the browser's word for how, undefined when it has none. */
  | { by: "input"; text: string; inputType: string | undefined }
  /** The app put these words there. */
  | { by: "app"; words: Words }

// Dictation by the system comes as one of these too. A paste, a drop and the rest do not.
const TYPING: ReadonlySet<string | undefined> = new Set([
  "insertText",
  "insertCompositionText",
  "insertFromComposition",
  "insertLineBreak",
  "insertParagraph",
  "insertReplacementText",
])

export function openBox({ text, typed }: Words): BoxWords {
  const allTyped = typed || text === ""
  return { text, typed: allTyped, onlyTyped: allTyped }
}

/** Whether a change leaves typed words typed. */
function keepsTyped(box: BoxWords, change: BoxChange): boolean {
  if (change.by === "app") return change.words.typed
  const { inputType } = change
  if (inputType === "historyUndo" || inputType === "historyRedo")
    return box.onlyTyped
  return (
    box.typed &&
    (TYPING.has(inputType) || inputType?.startsWith("delete") === true)
  )
}

/** Once other words are in the box it counts as typed again only after it was empty. */
export function nextWords(box: BoxWords, change: BoxChange): BoxWords {
  const text = change.by === "app" ? change.words.text : change.text
  const typed = text === "" || keepsTyped(box, change)
  return { text, typed, onlyTyped: box.onlyTyped && typed }
}
