import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"

/*
 * The loading shapes of the cards. A view shows one of these while its own read is in flight. A
 * shape is markup only: the view keeps its own `role="status"` line, and nothing here announces
 * anything.
 */

/** `count` full-width blocks of one height. */
function SkeletonRows({
  count,
  className,
}: {
  count: number
  className: string
}) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <Skeleton key={index} className={cn("w-full", className)} />
      ))}
    </>
  )
}

/** What eido did: the audit rows. */
export function ActivityRowsSkeleton() {
  return <SkeletonRows count={6} className="h-14" />
}

/** One intent's history. */
export function HistoryRowsSkeleton() {
  return <SkeletonRows count={2} className="h-12" />
}

/** The dial's strip, the graph and the panel, at the size the editor takes. */
export function AccessEditorSkeleton({ compact }: { compact: boolean }) {
  if (compact)
    return (
      <div className="flex flex-col gap-3 px-4 pb-4">
        <Skeleton className="h-11 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    )
  return (
    <div className="flex flex-col gap-4 px-4 pb-4">
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-16 w-full" />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_23rem]">
        <Skeleton className="h-96 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    </div>
  )
}

/** A conversation opening in Past chats. */
export function ConversationSkeleton() {
  return (
    <>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="ml-auto h-10 w-2/3" />
      <SkeletonRows count={2} className="h-16" />
    </>
  )
}
