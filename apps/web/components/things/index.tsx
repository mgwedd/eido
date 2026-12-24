"use client"

import * as React from "react"

import type { ThingProps } from "@/components/things/context"
import type { ThingKind } from "@/lib/things"

/** The component of each thing, fetched the first time it opens. */
export const THING_COMPONENTS: Readonly<
  Record<ThingKind, React.ComponentType<ThingProps>>
> = {
  day: React.lazy(() => import("@/components/things/day")),
  waiting: React.lazy(() => import("@/components/things/waiting")),
  bills: React.lazy(() => import("@/components/things/bills")),
  replies: React.lazy(() => import("@/components/things/replies")),
  documents: React.lazy(() => import("@/components/things/documents")),
  document: React.lazy(() => import("@/components/things/document")),
  collections: React.lazy(() => import("@/components/things/collections")),
  money: React.lazy(() => import("@/components/things/money")),
  done: React.lazy(() => import("@/components/things/done")),
  chats: React.lazy(() => import("@/components/things/chats")),
  access: React.lazy(() => import("@/components/things/access")),
  connections: React.lazy(() => import("@/components/things/connections")),
  folders: React.lazy(() => import("@/components/things/folders")),
  "folders-review": React.lazy(
    () => import("@/components/things/folders-review")
  ),
  messages: React.lazy(() => import("@/components/things/messages")),
  "messages-review": React.lazy(
    () => import("@/components/things/messages-review")
  ),
  pass: React.lazy(() => import("@/components/things/pass")),
  drive: React.lazy(() => import("@/components/things/drive")),
  you: React.lazy(() => import("@/components/things/you")),
  model: React.lazy(() => import("@/components/things/model")),
  devices: React.lazy(() => import("@/components/things/devices")),
  look: React.lazy(() => import("@/components/things/look")),
  setup: React.lazy(() => import("@/components/setup/setup-card")),
  update: React.lazy(() => import("@/components/update/update-card")),
  health: React.lazy(() => import("@/components/health/health-card")),
  dev: React.lazy(() => import("@/components/things/dev")),
  recovery: React.lazy(() => import("@/components/things/recovery")),
}
