export type DraftPart = { kind: "text" | "gap"; text: string }

/** A draft cut at its `[[gaps]]`, so each one can be marked where it stands. */
export function draftParts(body: string): DraftPart[] {
  const parts: DraftPart[] = []
  let end = 0
  for (const match of body.matchAll(/\[\[([^[\]]+)\]\]/g)) {
    if (match.index > end)
      parts.push({ kind: "text", text: body.slice(end, match.index) })
    parts.push({ kind: "gap", text: (match[1] ?? "").trim() })
    end = match.index + match[0].length
  }
  if (end < body.length) parts.push({ kind: "text", text: body.slice(end) })
  return parts
}

/** Core's own rule: a text with a gap marker left in it is never sent or saved. */
export function hasGap(body: string): boolean {
  return body.includes("[[") || body.includes("]]")
}
