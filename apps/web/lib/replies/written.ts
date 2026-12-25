import * as React from "react"
import { readTextDraft, saveTextDraft } from "@/lib/text-draft"

/** What the owner has in the box: which prepared text, and their own version of each. */
export interface Written {
  choice: number
  edits: Readonly<Record<number, string>>
}

export type WrittenReplies = ReadonlyMap<string, Written>

export const NOTHING_WRITTEN: Written = { choice: 0, edits: {} }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function writtenIn(value: unknown): Written | undefined {
  if (!isRecord(value) || !isRecord(value["edits"])) return undefined
  const { choice, edits } = value
  if (typeof choice !== "number") return undefined
  return {
    choice,
    edits: Object.fromEntries(
      Object.entries(edits).filter(
        (edit): edit is [string, string] => typeof edit[1] === "string"
      )
    ),
  }
}

function parse(kept: string): WrittenReplies {
  try {
    const stored: unknown = kept === "" ? {} : JSON.parse(kept)
    return new Map(
      Object.entries(isRecord(stored) ? stored : {}).flatMap(([id, value]) => {
        const written = writtenIn(value)
        return written === undefined ? [] : [[id, written] as const]
      })
    )
  } catch {
    return new Map()
  }
}

const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function save(replies: WrittenReplies): void {
  saveTextDraft("replies", {
    text: replies.size === 0 ? "" : JSON.stringify(Object.fromEntries(replies)),
    typed: false,
  })
  for (const listener of [...listeners]) listener()
}

/** Changes what is written in one conversation. */
export function write(id: string, change: (now: Written) => Written): void {
  const replies = parse(readTextDraft("replies").text)
  save(new Map(replies).set(id, change(replies.get(id) ?? NOTHING_WRITTEN)))
}

/** The reply went out or was turned down: nothing of it is kept. */
export function forgetWritten(id: string): void {
  const replies = new Map(parse(readTextDraft("replies").text))
  if (replies.delete(id)) save(replies)
}

/**
 * The replies not sent yet, by conversation. They are kept in this tab until each is sent or turned
 * down, so closing the card or signing in again loses none.
 */
export function useWritten(): WrittenReplies {
  const kept = React.useSyncExternalStore(
    subscribe,
    () => readTextDraft("replies").text,
    () => ""
  )
  return React.useMemo(() => parse(kept), [kept])
}
