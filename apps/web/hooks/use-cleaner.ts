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

/** A word as the finder compares it, so "Zoë" lets go of the "zoe" that hid it. */
const wordKey = (word: string) =>
  word.trim().normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()

/**
 * A tapped detail keeps its tap by where it stands: a better look can give it another number. A tap
 * that shows something carries over only to the very same detail, so a new search never shows more
 * than the owner chose to. A sentence and what stands in it are not the same detail.
 */
function carried(
  taps: ReadonlyMap<number, boolean>,
  before: readonly GateCleanDetail[],
  after: readonly GateCleanDetail[]
): ReadonlyMap<number, boolean> {
  const kept = new Map<number, boolean>()
  for (const [n, hidden] of taps) {
    const held = before.find((detail) => detail.n === n)
    if (held === undefined) continue
    for (const detail of after) {
      const same = detail.type === held.type && detail.value === held.value
      const covers =
        detail.kind !== "secret" &&
        (detail.kind === "sensitive") === (held.kind === "sensitive") &&
        detail.spans.some((one) =>
          held.spans.some((span) => one.from < span.to && one.to > span.from)
        )
      if (covers && (hidden || same)) kept.set(detail.n, hidden)
    }
  }
  return kept
}

/**
 * One text being cleaned. The patterns answer at once; the names come after, from the Mac's index
 * and local model, and only add to what was found. The text lives here and nowhere else: closing
 * the card forgets it.
 */
export function useCleaner() {
  const [text, show] = React.useState<Text | undefined>(undefined)
  const [searches, setSearches] = React.useState(0)
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [dial, setDial] = React.useState(0)
  const [taps, setTaps] = React.useState<ReadonlyMap<number, boolean>>(
    new Map()
  )
  /** The text as the last search left it; every search starts from here and ends here. */
  const latest = React.useRef<Text | undefined>(undefined)
  const line = React.useRef<Promise<unknown>>(Promise.resolve())
  const looking = React.useRef<AbortController | undefined>(undefined)
  React.useEffect(() => () => looking.current?.abort(), [])

  const hides = React.useMemo(() => hidesAt(dial, taps), [dial, taps])

  /**
   * Searches again with `edit` made to the text. Searches run one after another, so a slow answer
   * never undoes a later one, and one that fails changes nothing. Answers with the text as it now
   * is, or undefined when it did not change.
   */
  const search = (edit: (held: Text) => Text): Promise<Text | undefined> => {
    const run = async () => {
      const held = latest.current
      if (held === undefined) return undefined
      const wanted = edit(held)
      const found = await findDetails({
        text: wanted.text,
        ...(wanted.letters === "" ? {} : { letters: wanted.letters }),
        names: wanted.names,
        words: wanted.words,
        numbered: itemsOf(wanted.details),
      })
      // A new text took this one's place meanwhile.
      if (latest.current !== held) return undefined
      if (found.kind !== "ok") {
        setError(problem(found))
        return undefined
      }
      const next = { ...wanted, ...found.value }
      latest.current = next
      setError(undefined)
      setTaps((known) => carried(known, held.details, next.details))
      show(next)
      return next
    }
    setSearches((n) => n + 1)
    const result = line.current.then(run).finally(() => {
      setSearches((n) => n - 1)
    })
    line.current = result.catch(() => undefined)
    return result
  }

  const start = async (raw: string) => {
    looking.current?.abort()
    const { signal } = (looking.current = new AbortController())
    latest.current = {
      text: raw,
      letters: "",
      details: [],
      names: [],
      words: [],
      look: "looking",
    }
    setTaps(new Map())
    if ((await search((held) => held)) === undefined || signal.aborted) return
    const names = await findNames(raw, signal)
    if (signal.aborted) return
    const look = names?.complete === true ? "done" : "missed"
    const full = await search((held) => ({
      ...held,
      names: names?.names ?? [],
      look,
    }))
    const held = latest.current
    if (full === undefined && !signal.aborted) {
      latest.current = { ...held, look: "missed" }
      show(latest.current)
    }
  }

  const removeWord = (word: string) =>
    search((held) => ({
      ...held,
      words: held.words.filter((one) => wordKey(one) !== wordKey(word)),
    }))

  /** False when the word hid nothing more. */
  const addWord = async (word: string): Promise<boolean> => {
    let before = 0
    const own = (one: Text) =>
      one.details
        .filter((detail) => detail.kind === "own")
        .reduce((sum, detail) => sum + detail.spans.length, 0)
    const next = await search((held) => {
      before = own(held)
      return { ...held, words: [...held.words, word] }
    })
    return next === undefined || own(next) > before
  }

  const tap = (detail: GateCleanDetail) => {
    if (detail.kind === "secret") return
    if (detail.kind === "own") {
      void removeWord(detail.value)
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
          const fresh = await search((held) => ({ ...held, letters: "" }))
          if (fresh === undefined) throw new Refused()
          letters = fresh.letters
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
    finding: searches > 0,
    error,
    dial,
    hides,
    open,
    tapped: taps.size > 0,
    setDial,
    start,
    clear: () => {
      looking.current?.abort()
      latest.current = undefined
      show(undefined)
      setError(undefined)
      setTaps(new Map())
    },
    tap,
    untap: () => {
      setTaps(new Map())
    },
    addWord,
    copy,
  }
}

export type Cleaner = ReturnType<typeof useCleaner>
