import type { GateNotPutBack } from "@eido/schemas"
import { notPutBackText, stoodBefore } from "@/lib/undo"

/** What an undo left as it is, with what stood there before, so nothing is lost. */
export function NotPutBack({
  name,
  parts,
}: {
  /** Which change it is about, where several are undone at once. */
  name?: string
  parts: readonly GateNotPutBack[]
}) {
  const before = stoodBefore(parts)
  return (
    <span className="flex min-w-0 flex-col gap-1 text-xs break-words text-muted-foreground">
      <span>
        {name === undefined ? "" : `${name}: `}
        {notPutBackText(parts)}
      </span>
      {before.map(({ part, before: text }) => (
        <span
          key={part}
          className="max-h-40 overflow-y-auto whitespace-pre-wrap"
          tabIndex={text.length > 400 ? 0 : undefined}
        >
          {`The ${part} before: ${text}`}
        </span>
      ))}
    </span>
  )
}
