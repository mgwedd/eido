"use client"

import * as React from "react"
import { goToUnlock } from "@/components/approval-parts"
import { clearTexts, refusalText } from "@/lib/replies/core"
import type { WaitingText } from "@/lib/replies/texts"

/** A conversation to sort, how far the owner saw it, and what the line that says so calls it. */
export interface Clearable extends Pick<WaitingText, "chat" | "seen"> {
  who: string
}

/** What became of the last Clear. */
export interface ClearNotice {
  text: string
  alert: boolean
  /** The conversations Undo brings back. */
  undo: readonly string[]
  undoing: boolean
}

/** Why a conversation is off the list: core is asked now, or took it while `read` was shown. */
type Mark = { asking: true } | { asking: false; read: object | null }

export interface Clearing {
  isCleared: (chat: string) => boolean
  notice: ClearNotice | null
  clear: (texts: readonly Clearable[]) => void
  undo: () => void
}

/**
 * Sorting text conversations. They leave the list at once and come back when core did not take it.
 * `read` is the list core last gave: what was cleared stays away until a newer one is read, and
 * from there core's word counts, so a newer text brings its conversation back.
 */
export function useClearing(read: object | null, reload: () => void): Clearing {
  const [marks, setMarks] = React.useState<ReadonlyMap<string, Mark>>(new Map())
  const [notice, setNotice] = React.useState<ClearNotice | null>(null)
  const latest = React.useRef(read)
  React.useEffect(() => {
    latest.current = read
  })

  const mark = (chats: readonly string[], to: Mark) =>
    setMarks((current) => {
      const next = new Map(current)
      for (const chat of chats) next.set(chat, to)
      return next
    })
  const unmark = (chats: readonly string[]) =>
    setMarks((current) => {
      const next = new Map(current)
      for (const chat of chats) next.delete(chat)
      return next
    })

  const clear = async (texts: readonly Clearable[]) => {
    const chats = texts.map(({ chat }) => chat)
    mark(chats, { asking: true })
    setNotice(null)
    const answer = await clearTexts({
      chats: texts.map(({ chat, seen }) => ({ chat, seen })),
      cleared: true,
    })
    if (!answer.ok) {
      unmark(chats)
      if (answer.reason === "unauthenticated") return goToUnlock()
      return setNotice({
        text: refusalText(answer.reason, "cleared"),
        alert: true,
        undo: [],
        undoing: false,
      })
    }
    const changed = new Set(answer.value.chats)
    const done = texts.filter(({ chat }) => changed.has(chat))
    const undo = done.map(({ chat }) => chat)
    // One core left out is no longer open there, which the next read shows.
    unmark(chats.filter((chat) => !changed.has(chat)))
    mark(undo, { asking: false, read: latest.current })
    const [first] = done
    setNotice({
      text:
        first === undefined
          ? "Nothing was cleared."
          : done.length === 1
            ? `${first.who} cleared.`
            : `${String(done.length)} cleared.`,
      alert: first === undefined,
      undo,
      undoing: false,
    })
    reload()
  }

  const undo = async (from: ClearNotice) => {
    const pending = { ...from, undoing: true }
    /** A Clear pressed meanwhile has a line of its own. */
    const settle = (next: ClearNotice | null) =>
      setNotice((current) => (current === pending ? next : current))
    setNotice(pending)
    const answer = await clearTexts({ chats: [...from.undo], cleared: false })
    if (answer.ok) {
      unmark(from.undo)
      settle(null)
      return reload()
    }
    if (answer.reason === "unauthenticated") return goToUnlock()
    settle({
      ...from,
      text: refusalText(answer.reason, "changed"),
      alert: true,
    })
  }

  return {
    isCleared: (chat) => {
      const at = marks.get(chat)
      return at !== undefined && (at.asking || at.read === read)
    },
    notice,
    clear: (texts) => {
      if (texts.length > 0) void clear(texts)
    },
    undo: () => {
      if (notice !== null && !notice.undoing) void undo(notice)
    },
  }
}
