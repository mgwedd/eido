import { ActivityView } from "@/components/activity-view"

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ intent?: string | string[]; run?: string | string[] }>
}) {
  const { intent, run } = await searchParams
  return (
    <ActivityView
      intentId={typeof intent === "string" ? intent : undefined}
      runId={typeof run === "string" ? run : undefined}
    />
  )
}
