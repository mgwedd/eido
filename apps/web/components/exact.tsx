import { exact, exactTitle, hasUnseen } from "@/lib/replies/plain"

/**
 * Text that says what will be signed, or came from outside: a character nobody can see shows as a
 * mark, and one that turns the writing direction cannot reorder what is around it.
 */
export function Exact({ children }: { children: string }) {
  return <bdi>{exact(children)}</bdi>
}

/** The same for a title, which may hold a name set apart from what stands beside it. */
export function ExactTitle({ children }: { children: string }) {
  return <bdi>{exactTitle(children)}</bdi>
}

/** Under a box the owner types in, which cannot show them: the text again, with marks. */
export function UnseenNote({ text }: { text: string }) {
  if (!hasUnseen(text)) return null
  return (
    <div role="status" className="flex flex-col gap-1 text-sm">
      <span className="text-destructive">
        Holds characters you cannot see, marked here:
      </span>
      <span className="max-h-40 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap">
        <Exact>{text}</Exact>
      </span>
    </div>
  )
}
