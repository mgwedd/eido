// A remote assistant gets an answer, never the owner's mail (ADR 0018). An answer that repeats a
// long run of the material it was drawn from is a copy, whatever the question asked for, so core
// withholds it before it reaches the gate. The gate cannot run this check: it never holds the
// material. A summary of one item is held to the same.

/** Consecutive words an answer may share with its material; one more is a verbatim repeat. */
export const VERBATIM_RUN_WORDS = 12

/** The text's words, folded (NFKC, lower case) and split on anything but letters and digits. */
function words(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0)
}

function runs(list: readonly string[], size: number): string[] {
  const keys: string[] = []
  for (let i = 0; i + size <= list.length; i += 1)
    keys.push(list.slice(i, i + size).join(" "))
  return keys
}

/** True when `answer` and `material` share `VERBATIM_RUN_WORDS` or more consecutive words. */
export function repeatsMaterial(answer: string, material: string): boolean {
  const said = words(answer)
  if (said.length < VERBATIM_RUN_WORDS) return false
  const source = new Set(runs(words(material), VERBATIM_RUN_WORDS))
  for (const run of runs(said, VERBATIM_RUN_WORDS))
    if (source.has(run)) return true
  return false
}
