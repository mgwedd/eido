import type { Metadata } from "next"

import { AccessView } from "@/components/access/access-view"

export const metadata: Metadata = { title: "Who gets what" }

const PARAMS = ["review", "thing", "party"] as const

export default async function Page({
  searchParams,
}: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>
}>) {
  const query = await searchParams
  const params: Record<string, string> = {}
  for (const name of PARAMS) {
    const value = query[name]
    if (typeof value === "string") params[name] = value
  }
  return <AccessView params={params} />
}
