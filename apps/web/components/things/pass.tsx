"use client"

import { ProtonPassView } from "@/components/proton-pass-view"
import { OneConnection } from "@/components/one-connection"
import type { ThingProps } from "@/components/things/context"

export default function PassCard({ size }: ThingProps) {
  if (size === "card") return <OneConnection id="proton-pass" />
  return <ProtonPassView />
}
