"use client"

import { ProtonDriveView } from "@/components/proton-drive-view"
import { OneConnection } from "@/components/one-connection"
import type { ThingProps } from "@/components/things/context"

export default function DriveCard({ size }: ThingProps) {
  if (size === "card") return <OneConnection id="proton-drive" />
  return <ProtonDriveView />
}
