// Contacts names come from the owner's address book, and anyone who sends a contact card can word
// one. The reader cleans them; the gate shows a name beside the recipient on a card the owner
// signs, so it takes no name that could pass for something else.

const MAX_NAME_CHARS = 100
/** Control, invisible, bidirectional, private-use and line-breaking characters. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}]/u
/** Seven digits in a row, whatever separates them, are a phone number and not a name. */
const PHONE = /(?:\p{Nd}[\s().+-]*){7}/u

/** Whether `name` may be shown beside a handle: never one that reads as another handle. */
export const showableName = (name: string): boolean =>
  name.trim() !== "" &&
  [...name].length <= MAX_NAME_CHARS &&
  !HIDDEN.test(name) &&
  !name.includes("@") &&
  !PHONE.test(name)

/**
 * The name of each asked handle that the answer names exactly once. A handle that was not asked
 * for, one named in two ways and a name that cannot be shown have none.
 */
export function nameByHandle(
  asked: readonly string[],
  answered: readonly { handle: string; name: string }[]
): Map<string, string> {
  const wanted = new Set(asked)
  const found = new Map<string, Set<string>>()
  for (const { handle, name } of answered) {
    if (!wanted.has(handle)) continue
    found.set(handle, (found.get(handle) ?? new Set()).add(name))
  }
  const names = new Map<string, string>()
  for (const [handle, options] of found) {
    const [name] = options
    if (options.size === 1 && name !== undefined && showableName(name))
      names.set(handle, name)
  }
  return names
}
