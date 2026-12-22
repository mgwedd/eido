import type { Metadata } from "next"

import { ProtonDriveView } from "@/components/proton-drive-view"

export const metadata: Metadata = { title: "Proton Drive" }

export default function Page() {
  return <ProtonDriveView />
}
