import {
  AccessEditorSkeleton,
  ActivityRowsSkeleton,
  AdminConnectorsSkeleton,
  AdminDevSkeleton,
  AdminDevicesSkeleton,
  AdminModelsSkeleton,
  AdminRoutingSkeleton,
  AdminStatusSkeleton,
  ChainBannerSkeleton,
  ConnectorCardsSkeleton,
  ConnectorsCardSkeleton,
  DoneAutomaticallySkeleton,
  DocumentViewerSkeleton,
  DueSoonSkeleton,
  ListSkeleton,
  MorningBriefSkeleton,
  NeedsYouSkeleton,
  PageHeaderSkeleton,
  ProfileSkeleton,
  QueueCardSkeleton,
  RepliesSkeleton,
  RequestBoxSkeleton,
  RouteSkeleton,
  SETTINGS_SECTIONS,
  SettingsSectionSkeleton,
  SkeletonCard,
  TodayEventsSkeleton,
  ToolbarSkeleton,
} from "@/components/skeletons"
import { Card, CardContent } from "@eido/ui/components/card"
import { Skeleton } from "@eido/ui/components/skeleton"

/*
 * What each route shows from the moment a link is followed until its page arrives. A route's
 * `loading.tsx` renders one of these, so the page frame is already there when the click lands
 * and the content fills in under it. They are the same shapes the views show while their own
 * reads are in flight (`skeletons.tsx`), so nothing moves when the page takes over, and they
 * carry no text and no data: the page's own status line announces the load.
 */

export function TodayLoading() {
  return (
    <RouteSkeleton>
      <PageHeaderSkeleton subtitle />
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
        <div className="order-2 flex flex-col gap-6 lg:order-1 lg:col-span-2">
          <SkeletonCard>
            <TodayEventsSkeleton />
          </SkeletonCard>
          <SkeletonCard>
            <MorningBriefSkeleton />
          </SkeletonCard>
          <SkeletonCard>
            <DueSoonSkeleton />
          </SkeletonCard>
          <SkeletonCard>
            <DoneAutomaticallySkeleton />
          </SkeletonCard>
        </div>
        <div className="contents lg:order-2 lg:col-span-1 lg:flex lg:flex-col lg:gap-6">
          <div className="order-1">
            <SkeletonCard>
              <NeedsYouSkeleton />
            </SkeletonCard>
          </div>
          <div className="order-3">
            <SkeletonCard>
              <ConnectorsCardSkeleton />
            </SkeletonCard>
          </div>
        </div>
      </div>
    </RouteSkeleton>
  )
}

export function AskLoading() {
  return (
    <RouteSkeleton className="mx-auto w-full max-w-5xl flex-1">
      <div className="flex items-center justify-between gap-3">
        <PageHeaderSkeleton size="2xl" />
        <Skeleton className="size-11 md:w-56" />
      </div>
      <Skeleton className="mt-auto h-24 w-full rounded-2xl" />
    </RouteSkeleton>
  )
}

export function QueueLoading() {
  return (
    <RouteSkeleton>
      <PageHeaderSkeleton />
      <RequestBoxSkeleton />
      <QueueCardSkeleton />
    </RouteSkeleton>
  )
}

export function ActivityLoading() {
  return (
    <RouteSkeleton>
      <PageHeaderSkeleton />
      <ChainBannerSkeleton />
      <ActivityRowsSkeleton />
    </RouteSkeleton>
  )
}

export function DocumentsLoading() {
  return (
    <RouteSkeleton className="gap-6">
      <PageHeaderSkeleton size="2xl" subtitle />
      <ToolbarSkeleton />
      <div className="flex flex-col gap-3">
        <ListSkeleton />
      </div>
    </RouteSkeleton>
  )
}

export function CollectionsLoading() {
  return (
    <RouteSkeleton className="gap-6">
      <PageHeaderSkeleton size="2xl" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    </RouteSkeleton>
  )
}

export function LedgerLoading() {
  return (
    <RouteSkeleton className="gap-6">
      <PageHeaderSkeleton size="2xl" subtitle />
      <ToolbarSkeleton count={3} />
      <div className="flex flex-col gap-3">
        <ListSkeleton />
      </div>
    </RouteSkeleton>
  )
}

export function TransactionsLoading() {
  return (
    <RouteSkeleton className="gap-6">
      <PageHeaderSkeleton size="2xl" subtitle />
      <ToolbarSkeleton count={4} />
      <div className="flex flex-col gap-3">
        <ListSkeleton />
      </div>
    </RouteSkeleton>
  )
}

export function RepliesLoading() {
  return (
    <RouteSkeleton className="gap-6">
      <PageHeaderSkeleton size="2xl" subtitle />
      <ToolbarSkeleton />
      <RepliesSkeleton />
    </RouteSkeleton>
  )
}

export function DocumentLoading() {
  return <DocumentViewerSkeleton />
}

export function ProfileLoading() {
  return (
    <RouteSkeleton>
      <PageHeaderSkeleton />
      <ProfileSkeleton />
    </RouteSkeleton>
  )
}

export function SettingsLoading() {
  return (
    <RouteSkeleton>
      <PageHeaderSkeleton />
      <div className="flex max-w-2xl flex-col gap-4">
        {SETTINGS_SECTIONS.map((section) => (
          <SettingsSectionSkeleton key={section} section={section} />
        ))}
      </div>
    </RouteSkeleton>
  )
}

/** The folder editor and the folder review: back link and title, then the one line they open with. */
export function FolderLoading() {
  return (
    <RouteSkeleton>
      <div className="flex flex-col gap-1">
        <Skeleton className="h-11 w-24" />
        <PageHeaderSkeleton />
      </div>
      <div className="flex max-w-5xl flex-col gap-4">
        <Skeleton className="h-5 w-56" />
      </div>
    </RouteSkeleton>
  )
}

/** The Messages picker and its review: back link and title, then the rows. */
export function MessagesLoading() {
  return (
    <RouteSkeleton>
      <div className="flex flex-col gap-1">
        <Skeleton className="h-11 w-24" />
        <PageHeaderSkeleton />
      </div>
      <div className="flex flex-col gap-2">
        {Array.from({ length: 5 }, (_, index) => (
          <Skeleton key={index} className="h-16 w-full" />
        ))}
      </div>
    </RouteSkeleton>
  )
}

/** A page of signed settings: back link and title, then the line it opens with and its cards. */
export function SignedSettingsLoading() {
  return (
    <RouteSkeleton>
      <div className="flex flex-col gap-1">
        <Skeleton className="h-11 w-24" />
        <PageHeaderSkeleton />
      </div>
      <div className="flex max-w-2xl flex-col gap-4">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    </RouteSkeleton>
  )
}

/** The access editor: title, the dial, then the graph with its panel beside it. */
export function AccessLoading() {
  return (
    <RouteSkeleton>
      <div className="flex flex-col gap-1">
        <Skeleton className="h-11 w-24" />
        <PageHeaderSkeleton />
      </div>
      <AccessEditorSkeleton />
    </RouteSkeleton>
  )
}

export function RecoveryLoading() {
  return (
    <RouteSkeleton className="gap-4">
      <PageHeaderSkeleton />
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col gap-5">
          <Skeleton className="h-5 w-32" />
        </CardContent>
      </Card>
    </RouteSkeleton>
  )
}

export function ConnectorsLoading() {
  return (
    <RouteSkeleton>
      <PageHeaderSkeleton subtitle />
      <ConnectorCardsSkeleton />
    </RouteSkeleton>
  )
}

/*
 * The Admin tabs. `AdminShell` (title, tabs, step-up chip) is the Admin layout, so it stays on
 * screen; these fill only the space under the tab bar.
 */

export function AdminStatusLoading() {
  return (
    <RouteSkeleton>
      <AdminStatusSkeleton />
    </RouteSkeleton>
  )
}

export function AdminConnectorsLoading() {
  return (
    <RouteSkeleton className="gap-3">
      <AdminConnectorsSkeleton />
    </RouteSkeleton>
  )
}

export function AdminModelLoading() {
  return (
    <RouteSkeleton>
      <AdminModelsSkeleton />
    </RouteSkeleton>
  )
}

export function AdminDevicesLoading() {
  return (
    <RouteSkeleton>
      <AdminDevicesSkeleton />
    </RouteSkeleton>
  )
}

export function AdminInferenceLoading() {
  return (
    <RouteSkeleton className="gap-3">
      <AdminRoutingSkeleton />
    </RouteSkeleton>
  )
}

export function AdminDevLoading() {
  return (
    <RouteSkeleton>
      <AdminDevSkeleton />
    </RouteSkeleton>
  )
}
