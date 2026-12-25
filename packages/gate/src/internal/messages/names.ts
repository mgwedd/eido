// Contacts names come from the owner's address book, and anyone who sends a contact card can word
// one. The reader cleans them; the gate shows a name beside the recipient on a card the owner
// signs, so it takes no name that could pass for something else.

const MAX_NAME_CHARS = 100
/**
 * Control, invisible, bidirectional, private-use and line-breaking characters, and the two symbols
 * that are drawn as nothing.
 */
const HIDDEN =
  /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u{1d159}]/u
/** Something that leaves ink: a mark alone or a space does not count. */
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u
/** Seven digits with only spaces or up to three signs between them are a phone number, not a name. */
const PHONE = /\p{N}(?:(?:[\s().+-]*|[^\p{L}\p{N}]{1,3})\p{N}){6}/u

/**
 * Whether `name` may be shown beside a handle: never one that reads as another handle. The checks
 * see the compatibility form, in which a fullwidth or circled character is the plain one.
 */
export function showableName(name: string): boolean {
  const plain = name.normalize("NFKC")
  return (
    [...name].length <= MAX_NAME_CHARS &&
    [...plain].length <= MAX_NAME_CHARS &&
    VISIBLE.test(plain) &&
    !HIDDEN.test(plain) &&
    !plain.includes("@") &&
    !PHONE.test(plain)
  )
}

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
