"use client"

import { AdminProvider } from "@/components/admin-step-up"
import { AskView } from "@/components/ask-view"
import { QueueCountProvider } from "@/components/queue-count"
import {
  ServerFactsProvider,
  type ServerFacts,
} from "@/components/things/server-facts"

/**
 * The one page: the chat, with what every card in it shares. One passkey step-up serves all the
 * cards that need one, so its prompt shows once however many are open.
 */
export function ChatShell({ facts }: { facts: ServerFacts }) {
  return (
    <ServerFactsProvider value={facts}>
      <AdminProvider>
        <QueueCountProvider>
          <AskView />
        </QueueCountProvider>
      </AdminProvider>
    </ServerFactsProvider>
  )
}
