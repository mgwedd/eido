"use client"

import { ProfileView } from "@/components/profile-view"
import type { ThingProps } from "@/components/things/context"

export default function YouCard({ size }: ThingProps) {
  return <ProfileView size={size} />
}
