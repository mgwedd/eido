import { QueueWorkspace } from "@/components/queue-workspace"

export default async function QueuePage({
  searchParams,
}: Readonly<{ searchParams: Promise<{ intent?: string | string[] }> }>) {
  const { intent } = await searchParams
  return (
    <QueueWorkspace
      initialId={typeof intent === "string" ? intent : undefined}
    />
  )
}
