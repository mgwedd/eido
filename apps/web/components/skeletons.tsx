import type { ReactNode } from "react"

import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"

/*
 * The loading shapes of the shell pages. A view shows one of these while its own read is in
 * flight, and the route's `loading.tsx` (see `route-loading.tsx`) shows the same one while the
 * route itself loads, so the two look identical and the layout does not jump between them.
 * A shape is markup only: the view keeps its own `role="status"` line, and nothing here
 * announces anything.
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

/** The page's own frame while its route loads: busy, with nothing to announce. */
export function RouteSkeleton({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <div aria-busy="true" className={cn("flex flex-col gap-5", className)}>
      {children}
    </div>
  )
}

/** A page title (`xl` or `2xl`), with a line under it when the page has one. */
export function PageHeaderSkeleton({
  size = "xl",
  subtitle = false,
}: {
  size?: "xl" | "2xl"
  subtitle?: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      <Skeleton className={cn("w-32", size === "xl" ? "h-7" : "h-8 w-44")} />
      {subtitle ? <Skeleton className="h-5 w-64 max-w-full" /> : null}
    </div>
  )
}

/** A card with a small heading bar, for the cards a page lays out before their data is in. */
export function SkeletonCard({ children }: { children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <Skeleton className="h-4 w-28" />
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{children}</CardContent>
    </Card>
  )
}

/** A row of pill-shaped controls: filters, view switches. */
export function ToolbarSkeleton({ count = 2 }: { count?: number }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {Array.from({ length: count }, (_, index) => (
        <Skeleton key={index} className="h-9 w-36" />
      ))}
    </div>
  )
}

/* Today's cards: the body of each while its read is in flight. */

export function NeedsYouSkeleton() {
  return <SkeletonRows count={2} className="h-12" />
}

export function TodayEventsSkeleton() {
  return <SkeletonRows count={3} className="h-8" />
}

export function MorningBriefSkeleton() {
  return (
    <>
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="mt-1 h-3 w-1/2" />
    </>
  )
}

export function DueSoonSkeleton() {
  return <SkeletonRows count={3} className="h-10" />
}

export function DoneAutomaticallySkeleton() {
  return <SkeletonRows count={2} className="h-10" />
}

export function ConnectorsCardSkeleton() {
  return <SkeletonRows count={2} className="h-10" />
}

/* Lists. */

/** Documents, Ledger and Transactions: a header row, then the rows. */
export function ListSkeleton() {
  return (
    <>
      <Skeleton className="h-10 w-full" />
      <SkeletonRows count={3} className="h-14" />
    </>
  )
}

/** Replies owed: the two cards, "waiting on you" and "waiting on them". */
export function RepliesSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      {[0, 1].map((column) => (
        <Card key={column}>
          <CardHeader className="pb-3">
            <Skeleton className="h-5 w-40" />
          </CardHeader>
          <CardContent className="space-y-3">
            <SkeletonRows count={3} className="h-12" />
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

/** Activity: the audit rows. */
export function ActivityRowsSkeleton() {
  return <SkeletonRows count={6} className="h-14" />
}

/** One intent's history. */
export function HistoryRowsSkeleton() {
  return <SkeletonRows count={2} className="h-12" />
}

/** The chain check line above the audit rows. */
export function ChainBannerSkeleton() {
  return (
    <div className="flex min-h-11 items-center">
      <Skeleton className="h-5 w-48" />
    </div>
  )
}

/** Queue: the card for the selected intent. */
export function QueueCardSkeleton() {
  return <Skeleton className="h-64 w-full" />
}

/** The request box above the queue: its label, then the prompt input. */
export function RequestBoxSkeleton() {
  return (
    <div className="flex flex-col gap-3">
      <Skeleton className="h-4 w-48" />
      <Skeleton className="h-28 w-full rounded-2xl" />
    </div>
  )
}

/** Connectors: one card per connector. */
export function ConnectorCardsSkeleton() {
  return <SkeletonRows count={3} className="h-40" />
}

/** Profile: the cards in two columns on a wide screen. */
export function ProfileSkeleton() {
  return (
    <div className="grid items-start gap-4 md:grid-cols-2">
      <div className="flex flex-col gap-4">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-96 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  )
}

/** Settings sections that wait on a read, by name, at the height of the section they stand for. */
const SETTINGS_SECTION_HEIGHT = {
  appearance: "h-24",
  notifications: "h-24",
  passkeys: "h-32",
  access: "h-32",
  data: "h-20",
  accounts: "h-24",
  security: "h-24",
} as const

type SettingsSection = keyof typeof SETTINGS_SECTION_HEIGHT

export function SettingsSectionSkeleton({
  section,
}: {
  section: SettingsSection
}) {
  return <Skeleton className={cn("w-full", SETTINGS_SECTION_HEIGHT[section])} />
}

/** The sections of Settings, top to bottom. */
export const SETTINGS_SECTIONS = [
  "appearance",
  "notifications",
  "passkeys",
  "access",
  "data",
  "accounts",
  "security",
] as const satisfies readonly SettingsSection[]

/** The signed-in SimpleFIN accounts rows. */
/** The dial's strip, the graph and the panel, at the size the editor takes. */
export function AccessEditorSkeleton() {
  return (
    <div className="flex flex-col gap-4 rounded-xl border p-4">
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-16 w-full" />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_23rem]">
        <Skeleton className="h-96 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    </div>
  )
}

export function SimpleFinRowsSkeleton() {
  return <SkeletonRows count={2} className="h-11" />
}

/** A document opening in the viewer. */
export function DocumentViewerSkeleton() {
  return (
    <div
      aria-busy="true"
      className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-4"
    >
      <div className="flex items-center gap-3">
        <Skeleton className="h-8 w-24" />
        <Skeleton className="h-8 w-64" />
      </div>
      <Skeleton className="h-96 w-full" />
    </div>
  )
}

/** A conversation opening in Ask search. */
export function ConversationSkeleton() {
  return (
    <>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="ml-auto h-10 w-2/3" />
      <SkeletonRows count={2} className="h-16" />
    </>
  )
}

/* Admin tabs: the body of each while its read is in flight. */

export function AdminStatusSkeleton() {
  return (
    <>
      <Skeleton className="h-52 w-full" />
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-52 w-full" />
    </>
  )
}

export function AdminConnectorsSkeleton() {
  return <SkeletonRows count={3} className="h-28" />
}

export function AdminModelsSkeleton() {
  return <SkeletonRows count={2} className="h-28" />
}

export function AdminRoutingSkeleton() {
  return (
    <>
      <Skeleton className="h-6 w-48" />
      <SkeletonRows count={2} className="h-32" />
    </>
  )
}

/** Admin Dev: the diagnostics block under the panel's toolbar. */
export function AdminDevSkeleton() {
  return <Skeleton className="h-40 w-full" />
}

/** Admin Devices has no read to wait on; this is the "Add a device" card the page opens with. */
export function AdminDevicesSkeleton() {
  return (
    <div className="flex max-w-xl flex-col gap-4">
      <Card>
        <CardHeader>
          <Skeleton className="h-5 w-32" />
        </CardHeader>
        <CardContent>
          <Skeleton className="h-12 w-52" />
        </CardContent>
      </Card>
    </div>
  )
}
