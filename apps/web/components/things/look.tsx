"use client"

import { SettingsView } from "@/components/settings-view"
import type { ThingProps } from "@/components/things/context"

export default function LookCard({ size }: ThingProps) {
  return <SettingsView size={size} />
}
