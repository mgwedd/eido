import type * as React from "react"

import type { ThingProps } from "@/components/things/context"
import type { ThingKind } from "@/lib/things"

/** Fetches the component of each thing. `code.ts` keeps what has come. */
export const THING_CODE: Readonly<
  Record<ThingKind, () => Promise<{ default: React.ComponentType<ThingProps> }>>
> = {
  day: () => import("@/components/things/day"),
  waiting: () => import("@/components/things/waiting"),
  bills: () => import("@/components/things/bills"),
  replies: () => import("@/components/things/replies"),
  documents: () => import("@/components/things/documents"),
  document: () => import("@/components/things/document"),
  collections: () => import("@/components/things/collections"),
  money: () => import("@/components/things/money"),
  done: () => import("@/components/things/done"),
  chats: () => import("@/components/things/chats"),
  inbox: () => import("@/components/things/inbox"),
  access: () => import("@/components/things/access"),
  routines: () => import("@/components/things/routines"),
  clean: () => import("@/components/clean/clean-card"),
  names: () => import("@/components/names/names-card"),
  connections: () => import("@/components/things/connections"),
  folders: () => import("@/components/things/folders"),
  "folders-review": () => import("@/components/things/folders-review"),
  messages: () => import("@/components/things/messages"),
  "messages-review": () => import("@/components/things/messages-review"),
  pass: () => import("@/components/things/pass"),
  passwords: () => import("@/components/things/passwords"),
  drive: () => import("@/components/things/drive"),
  you: () => import("@/components/things/you"),
  memories: () => import("@/components/things/memories"),
  model: () => import("@/components/things/model"),
  devices: () => import("@/components/things/devices"),
  look: () => import("@/components/things/look"),
  setup: () => import("@/components/setup/setup-card"),
  update: () => import("@/components/update/update-card"),
  health: () => import("@/components/health/health-card"),
  dev: () => import("@/components/things/dev"),
  recovery: () => import("@/components/things/recovery"),
}
