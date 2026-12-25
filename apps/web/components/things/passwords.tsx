"use client"

import { MovePassword, PasswordsFound } from "@/components/move-password"
import type { ThingProps } from "@/components/things/context"

export default function PasswordsCard({ params }: ThingProps) {
  const id = params["id"]
  return id === undefined ? (
    <PasswordsFound />
  ) : (
    <MovePassword key={id} id={id} />
  )
}
