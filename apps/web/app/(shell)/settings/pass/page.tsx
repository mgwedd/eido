import type { Metadata } from "next"

import { ProtonPassView } from "@/components/proton-pass-view"

export const metadata: Metadata = { title: "Proton Pass" }

export default function Page() {
  return <ProtonPassView />
}
