"use client"

import { MessagesPickerView } from "@/components/messages-picker-view"
import { OneConnection } from "@/components/one-connection"
import type { ThingProps } from "@/components/things/context"

export default function MessagesCard({ params, size }: ThingProps) {
  if (size === "card") return <OneConnection id="messages" />
  return <MessagesPickerView saved={params["saved"] === "1"} />
}
