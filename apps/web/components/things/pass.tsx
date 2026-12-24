"use client"

import { OneConnection } from "@/components/one-connection"
import { PasswordManagerView } from "@/components/password-manager-view"
import type { ThingProps } from "@/components/things/context"
import { PASS_CONNECTION } from "@/lib/connections"

export default function PassCard({ size }: ThingProps) {
  if (size === "card") return <OneConnection id={PASS_CONNECTION} />
  return <PasswordManagerView />
}
