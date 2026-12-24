import { findSecrets, secretsOf } from "./mask-secrets"
import type { MaskedItem } from "./mask-secrets"
import { foldKeepingPlace, foldText } from "./mask-text"

export { askedFor, secretsOf } from "./mask-secrets"
export type { MaskedItem } from "./mask-secrets"

/** What stands where a password was. */
const HIDDEN = "[hidden]"

/**
 * The text without the passwords, sign-in codes and keys that can be found in it: for whatever goes
 * to a reader outside the Mac. `under` is the title it stands under. `item` is every part of the
 * item it is a part of, so a password that only another part gives away is hidden here too.
 */
export function hideSecrets(
  raw: string,
  part: { under?: string; item?: MaskedItem } = {}
): string {
  const { text, fold } = foldKeepingPlace(raw)
  const under = foldText(part.under ?? "")
  const given = part.item === undefined ? [] : secretsOf(part.item)
  const spans = findSecrets(text, under, given)
  // Folding can join two things that stood apart, so the text as given is read too.
  if (text !== raw) spans.push(...findSecrets(raw, under, given).map(fold))
  if (spans.length === 0) return raw
  let shown = ""
  let at = 0
  for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
    if (end <= at) continue
    shown += start > at || at === 0 ? `${text.slice(at, start)}${HIDDEN}` : ""
    at = end
  }
  return shown + text.slice(at)
}
