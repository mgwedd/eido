import { CollectionsView } from "@/components/collections-view"

export default async function CollectionsPage({
  searchParams,
}: {
  searchParams: Promise<{ collection?: string | string[] }>
}) {
  const { collection } = await searchParams
  return (
    <CollectionsView
      selectedId={typeof collection === "string" ? collection : undefined}
    />
  )
}
