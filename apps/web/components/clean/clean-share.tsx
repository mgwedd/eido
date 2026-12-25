"use client"

import * as React from "react"
import { cleanItems, type GateCleanShare } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Input } from "@eido/ui/components/input"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Textarea } from "@eido/ui/components/textarea"
import { CleanDial } from "@/components/clean/clean-dial"
import { CleanText } from "@/components/clean/clean-text"
import { NOTHING, ToldLine, type Told } from "@/components/clean/clean-told"
import { InfoTip } from "@/components/info-tip"
import type { Cleaner, KeepDays } from "@/hooks/use-cleaner"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { placesIn, playFrom, type Places } from "@/lib/clean/motion"
import { dayOf, textNodes, wordAt } from "@/lib/clean/text"

const KEEP: readonly { days: KeepDays; name: string }[] = [
  { days: 7, name: "Way back for 7 days" },
  { days: 1, name: "Way back for 1 day" },
  { days: 30, name: "Way back for 30 days" },
  { days: 0, name: "No way back" },
]

function Paste({ cleaner }: { cleaner: Cleaner }) {
  const [draft, setDraft] = React.useState("")
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (draft.trim() !== "") void cleaner.start(draft)
      }}
    >
      <Textarea
        aria-label="Text to clean"
        autoComplete="off"
        spellCheck={false}
        placeholder="Paste a text"
        value={draft}
        maxLength={40_000}
        className="max-h-96 min-h-32"
        onChange={(event) => {
          setDraft(event.target.value)
        }}
        onPaste={(event) => {
          // A paste into an empty field is the whole text: no button to press.
          const pasted = event.clipboardData.getData("text/plain")
          if (draft === "" && pasted.trim() !== "" && pasted.length <= 40_000) {
            event.preventDefault()
            setDraft(pasted)
            void cleaner.start(pasted)
          }
        }}
      />
      <Button
        type="submit"
        className="self-start"
        disabled={draft.trim() === "" || cleaner.finding}
      >
        Find the details
      </Button>
    </form>
  )
}

/** Paste, slide, copy. */
export function CleanShare({
  cleaner,
  onShares,
}: {
  cleaner: Cleaner
  onShares: (shares: GateCleanShare[]) => void
}) {
  const { text, hides } = cleaner
  const [days, setDays] = React.useState<KeepDays>(7)
  const [told, setTold] = React.useState<Told>(NOTHING)
  const [word, setWord] = React.useState("")
  const root = React.useRef<HTMLDivElement>(null)
  const before = React.useRef<Places | undefined>(undefined)
  const shown = React.useRef<ReadonlySet<number>>(new Set())
  const still = useReducedMotion()

  const nodes = React.useMemo(
    () => (text === undefined ? [] : textNodes(text.text, text.details)),
    [text]
  )
  const items = React.useMemo(
    () => (text === undefined ? [] : cleanItems(text.details, hides)),
    [text, hides]
  )
  const secrets =
    text?.details.filter((detail) => detail.kind === "secret").length ?? 0

  /** Notes where everything stands just before it changes. */
  const moving = (change: () => void) => {
    if (root.current !== null && !still) before.current = placesIn(root.current)
    setTold(NOTHING)
    change()
  }
  React.useLayoutEffect(() => {
    const now = new Set(items.map((item) => item.n))
    const was = shown.current
    shown.current = now
    const from = before.current
    before.current = undefined
    if (from === undefined || root.current === null) return
    const values = new Map(
      text?.details
        .filter((detail) => now.has(detail.n) !== was.has(detail.n))
        .map((detail) => [detail.n, detail.value])
    )
    if (values.size > 0) playFrom(root.current, from, values)
  }, [items, text])

  const error =
    cleaner.error === undefined
      ? undefined
      : { text: cleaner.error, failed: true }
  if (text === undefined)
    return (
      <>
        <Paste cleaner={cleaner} />
        <ToldLine told={error ?? NOTHING} />
      </>
    )

  const hide = async (wanted: string) => {
    if (!(await cleaner.addWord(wanted)))
      setTold({
        text: `“${wanted}” isn’t in your text, or is hidden already.`,
      })
  }
  const copy = async () => {
    const result = await cleaner.copy(days)
    if (result.status === "failed") {
      setTold({ text: result.message, failed: true })
      return
    }
    if (result.shares !== undefined) onShares(result.shares)
    setTold({
      text:
        result.keptUntil === undefined
          ? "Copied."
          : `Copied. The way back stays on your Mac until ${dayOf(result.keptUntil, new Date())}.`,
    })
  }

  return (
    <div ref={root} className="flex flex-col gap-4">
      <CleanText
        text={text.text}
        letters={text.letters}
        nodes={nodes}
        hides={hides}
        onTap={(detail) => {
          moving(() => {
            cleaner.tap(detail)
          })
        }}
        onWord={(at) => {
          const tapped = wordAt(text.text, at)
          if (tapped !== undefined)
            moving(() => {
              void hide(tapped)
            })
        }}
      />
      <CleanDial
        dial={cleaner.dial}
        hidden={items.length + secrets}
        onDial={(dial) => {
          moving(() => {
            cleaner.setDial(dial)
          })
        }}
      />
      {items.length > 0 && (
        <ul aria-label="Hidden" className="flex flex-wrap gap-1.5">
          {items.map((item) => (
            <li
              key={item.n}
              data-detail={item.n}
              className="max-w-60 truncate rounded-2xl bg-muted px-2 py-0.5 text-xs"
            >
              {item.value}
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          const wanted = word.trim()
          if (wanted === "") return
          setWord("")
          moving(() => {
            void hide(wanted)
          })
        }}
      >
        <Input
          aria-label="Hide another word"
          autoComplete="off"
          spellCheck={false}
          placeholder="Hide another word"
          value={word}
          maxLength={200}
          onChange={(event) => {
            setWord(event.target.value)
          }}
        />
        <Button type="submit" variant="outline" disabled={word.trim() === ""}>
          Hide
        </Button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={text.look === "looking" || cleaner.finding}
          onClick={() => {
            void copy()
          }}
        >
          {text.look === "looking" ? "Looking for names…" : "Copy clean text"}
        </Button>
        <NativeSelect
          aria-label="Way back"
          value={days}
          onChange={(event) => {
            const picked = KEEP.find(
              (one) => String(one.days) === event.target.value
            )
            if (picked !== undefined) setDays(picked.days)
          }}
        >
          {KEEP.map((one) => (
            <NativeSelectOption key={one.days} value={one.days}>
              {one.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <InfoTip label="About the way back">
          Your Mac keeps which stand-in is which detail, so eido can put the
          real ones back. It goes when the days are up.
        </InfoTip>
        {cleaner.tapped && (
          <Button
            variant="ghost"
            onClick={() => {
              moving(cleaner.untap)
            }}
          >
            Undo taps
          </Button>
        )}
        <Button variant="ghost" onClick={cleaner.clear}>
          New text
        </Button>
      </div>
      <ToldLine told={error ?? told} />
      <p className="text-xs text-muted-foreground">
        {text.look === "missed"
          ? "Names may be missed. Read it before you share it."
          : "It can miss things. Read it before you share it."}
      </p>
    </div>
  )
}
