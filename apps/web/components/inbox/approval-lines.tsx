import type { ReactNode } from "react"
import type { SortGroup } from "@/lib/inbox/approval"
import { changeWords, count } from "@/lib/inbox/words"

/** The groups of one approval, each with its number and everything that happens to it. */
export function ApprovalLines({
  groups,
  more,
}: {
  groups: readonly SortGroup[]
  /** Said below a group, by its place in the approval. */
  more?: (index: number) => ReactNode
}) {
  return (
    <ul className="divide-y">
      {groups.map((group, index) => (
        <li
          key={index}
          className="flex min-h-11 items-start gap-3 py-2 text-sm"
        >
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="font-medium break-words">
              <bdi>{group.name}</bdi>
            </span>
            <span className="break-words text-muted-foreground">
              {changeWords(group.change)}
            </span>
            {more?.(index)}
          </div>
          <span className="shrink-0 font-medium tabular-nums">
            {count(group.count)}
          </span>
        </li>
      ))}
    </ul>
  )
}
