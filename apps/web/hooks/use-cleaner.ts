"use client"

import * as React from "react"
import {
  cleanItems,
  cleanText,
  type GateCleanDetail,
  type GateCleanName,
  type GateCleanOpen,
  type GateCleanShare,
} from "@eido/schemas"
import { findDetails, findNames, problem, saveClean } from "@/lib/clean/api"
import { hidesAt, itemsOf } from "@/lib/clean/text"

export type NamesLook = "looking" | "done" | "missed"
export type KeepDays = 0 | 1 | 7 | 30

type Text = {
  text: string
  letters: string
  details: GateCleanDetail[]
  names: GateCleanName[]
  words: string[]
  look: NamesLook
}

export type CopyResult =
  | { status: "copied"; keptUntil?: string; shares?: GateCleanShare[] }
  | { status: "failed"; message: string }

/** Writes text that is still being prepared: Safari allows it only inside the click itself. */
async function writeWhenReady(ready: Promise<string>): Promise<void> {
  if (typeof ClipboardItem === "undefined") {
    await navigator.clipboard.writeText(await ready)
    return
  }
  await navigator.clipboard.write([
    new ClipboardItem({
      "text/plain": ready.then(
        (text) => new Blob([text], { type: "text/plain" })
      ),
    }),
  ])
}

class Refused extends Error {}

/**
 * One text being cleaned. The patterns answer at once; the names come after, from the Mac's index
 * and local model, and only add to what was found. The text lives here and nowhere else: closing
 * the card forgets it.
 */
export function useCleaner() {
  const [text, show] = React.useState<Text | undefined>(undefined)
  // The text as it is now, for a search that ends after the owner changed something.
  const latest = React.useRef<Text | undefined>(undefined)
  const setText = (next: Text | undefined) => {
    latest.current = next
    show(next)
  }
  const [finding, setFinding] = React.useState(false)
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [dial, setDial] = React.useState(0)
  const [taps, setTaps] = React.useState<ReadonlyMap<number, boolean>>(
    new Map()
  )
  const running = React.useRef<AbortController | undefined>(undefined)
  React.useEffect(() => () => running.current?.abort(), [])

  const hides = React.useMemo(() => hidesAt(dial, taps), [dial, taps])

  /** Finds again with what is known, keeping the letters and numbers the text has. */
  const refind = async (
    known: Text,
    signal?: AbortSignal
  ): Promise<Text | undefined> => {
    const found = await findDetails(
      {
        text: known.text,
        ...(known.letters === "" ? {} : { letters: known.letters }),
        names: known.names,
        words: known.words,
        numbered: itemsOf(known.details),
      },
      signal
    )
    if (found.kind !== "ok") {
      setError(problem(found))
      return undefined
    }
    setError(undefined)
    return { ...known, ...found.value }
  }

  const start = async (raw: string) => {
    running.current?.abort()
    const controller = new AbortController()
    running.current = controller
    const { signal } = controller
    setFinding(true)
    try {
      const first = await refind(
        {
          text: raw,
          letters: "",
          details: [],
          names: [],
          words: [],
          look: "looking",
        },
        signal
      )
      if (first === undefined) return
      setText(first)
      setTaps(new Map())
      setFinding(false)
      const names = await findNames(raw, signal)
      if (signal.aborted) return
      const look = names?.complete === true ? "done" : "missed"
      // The owner may have added a word meanwhile, so this builds on the text as it is now.
      const now = latest.current
      if (now === undefined) return
      const full =
        names === undefined || names.names.length === 0
          ? now
          : await refind({ ...now, names: names.names }, signal)
      setText({ ...(full ?? now), look: full === undefined ? "missed" : look })
    } catch {
      // Only a newer text or a closed card stops this one.
    } finally {
      if (!signal.aborted) setFinding(false)
    }
  }

  const setWords = async (words: string[]) => {
    if (text === undefined) return
    const next = await refind({ ...text, words })
    const held = latest.current
    if (next !== undefined && held?.text === next.text)
      setText({ ...next, look: held.look })
  }

  const tap = (detail: GateCleanDetail) => {
    if (detail.kind === "secret") return
    if (detail.kind === "own") {
      const gone = detail.value.toLowerCase()
      void setWords(
        text?.words.filter((word) => word.toLowerCase() !== gone) ?? []
      )
      return
    }
    setTaps((held) => {
      const next = new Map(held)
      const hidden = hidesAt(dial, held)(detail)
      if (hidden === dial >= detail.at) next.set(detail.n, !hidden)
      else next.delete(detail.n)
      return next
    })
  }

  /**
   * Saves the way back, then copies. Saving comes first: a clean text on the clipboard whose way
   * back was not kept would look the same and never come back.
   */
  const copy = async (days: KeepDays): Promise<CopyResult> => {
    if (text === undefined) return { status: "failed", message: "" }
    let shares: GateCleanShare[] | undefined
    let letters = text.letters
    const prepare = async () => {
      const items = cleanItems(text.details, hides)
      if (days !== 0 && items.length > 0) {
        let saved = await saveClean({ letters, days, items })
        if (saved.kind === "refused" && saved.code === "clean_letters_taken") {
          const fresh = await refind({ ...text, letters: "" })
          if (fresh === undefined) throw new Refused()
          letters = fresh.letters
          setText(fresh)
          saved = await saveClean({ letters, days, items })
        }
        if (saved.kind !== "ok") throw new Refused(problem(saved))
        shares = saved.value.shares
      }
      return cleanText(text.text, text.details, letters, hides)
    }
    const ready = prepare()
    try {
      await writeWhenReady(ready)
    } catch {
      const refused = await ready.then(
        () => undefined,
        (cause: unknown) => cause
      )
      return {
        status: "failed",
        message:
          refused instanceof Refused && refused.message !== ""
            ? `Nothing was copied. ${refused.message}`
            : "Your browser didn’t allow copying. Try again.",
      }
    }
    const keptUntil = shares?.find((one) => one.letters === letters)?.expiresAt
    return {
      status: "copied",
      ...(shares === undefined ? {} : { shares }),
      ...(keptUntil === undefined ? {} : { keptUntil }),
    }
  }

  const open: GateCleanOpen | undefined = React.useMemo(
    () =>
      text === undefined
        ? undefined
        : {
            letters: text.letters,
            items: itemsOf(text.details),
            shared: cleanText(text.text, text.details, text.letters, hides),
          },
    [text, hides]
  )

  return {
    text,
    finding,
    error,
    dial,
    hides,
    open,
    tapped: taps.size > 0,
    setDial,
    start,
    clear: () => {
      running.current?.abort()
      setText(undefined)
      setError(undefined)
      setTaps(new Map())
    },
    tap,
    untap: () => {
      setTaps(new Map())
    },
    addWord: (word: string) => setWords([...(text?.words ?? []), word]),
    copy,
  }
}

export type Cleaner = ReturnType<typeof useCleaner>
