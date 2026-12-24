"use client"

import * as React from "react"
import type { Thread } from "@/lib/ask-threads"

/** What the Past chats card asks of the chat it is in. */
export type Chat = {
  threads: readonly Thread[]
  threadId: string
  /** Moves the chat to another conversation. */
  selectThread: (id: string) => void
  /** Reads the list again: a conversation may be newer than the chat. */
  reloadThreads: () => void
  /** Back to the question box, for a new question. */
  focusBox: () => void
}

const ChatContext = React.createContext<Chat | null>(null)

export const ChatProvider = ChatContext.Provider

export function useChat(): Chat {
  const chat = React.useContext(ChatContext)
  if (chat === null) throw new Error("useChat needs a ChatProvider")
  return chat
}
