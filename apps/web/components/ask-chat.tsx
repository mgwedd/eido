"use client"

import * as React from "react"
import type { Thread } from "@/lib/ask-threads"
import { performSignOut } from "@/lib/auth/sign-out"

/** What the Past chats card asks of the chat it is in. */
export type Chat = {
  threads: readonly Thread[]
  /** Whether that is the whole list. Until core gave one, `threads` holds the main chat alone. */
  threadsRead: "loading" | "error" | "ready"
  threadId: string
  /** Moves the chat to another conversation. */
  selectThread: (id: string) => void
  /** Reads the list again: a conversation may be newer than the chat. */
  reloadThreads: () => void
  /** Back to the question box, for a new question. */
  focusBox: () => void
  /** Signs out, once the owner lets go of what is not saved. */
  signOut: () => void
}

const ChatContext = React.createContext<Chat | null>(null)

export const ChatProvider = ChatContext.Provider

export function useChat(): Chat {
  const chat = React.useContext(ChatContext)
  if (chat === null) throw new Error("useChat needs a ChatProvider")
  return chat
}

/** Signs out. The chat asks first about what is not saved; beside it there is nothing to ask. */
export function useSignOut(): () => void {
  return React.useContext(ChatContext)?.signOut ?? (() => void performSignOut())
}
